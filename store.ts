/**
 * Isolated SQLite storage (ctx.storage.openDb) for the Mattermost channel plugin:
 * - mm_bot_settings: per-Bot Mattermost settings (the single source of truth since v0.2.0)
 * - mm_posts: inbound post_id dedup (survives restarts) + reply routing (channel_id/root_id)
 * - mm_channels: last seen create_at per channel, used for catch-up after reconnect
 * - mm_outbound: outbound delivery audit (never stores message text or token)
 *
 * Posts, channels and settings are keyed by bot_id so multiple pi-bot Bot bindings sharing the
 * same Mattermost workspace/channel never collide or shadow each other's state.
 */
import type { DatabaseSync } from 'node:sqlite';
import { defaultSettings, type MmBotSettingsPatch, type MmBotSettingsRow } from './config.js';

export interface MmPostRow {
  post_id: string;
  bot_id: string;
  request_id: string | null;
  channel_id: string;
  channel_type: string;
  root_id: string;
  sender_id: string;
  sender_name: string;
  create_at: number;
  ingested_at: number;
}

export interface MmChannelRow {
  channel_id: string;
  bot_id: string;
  channel_type: string;
  last_seen_at: number;
  last_post_id: string;
  updated_at: number;
}

export interface MmStore {
  getBotSettings(botId: string): MmBotSettingsRow | undefined;
  listBotSettings(): MmBotSettingsRow[];
  upsertBotSettings(botId: string, patch: MmBotSettingsPatch, now: number): MmBotSettingsRow;
  claimPost(input: {
    postId: string;
    botId: string;
    channelId: string;
    channelType: string;
    rootId: string;
    senderId: string;
    senderName: string;
    createAt: number;
    now: number;
  }): boolean;
  deletePost(botId: string, postId: string): void;
  setPostRequestId(botId: string, postId: string, requestId: string): void;
  findPostByRequestId(botId: string, requestId: string): MmPostRow | undefined;
  findPostByPostId(botId: string, postId: string): MmPostRow | undefined;
  listPendingClaims(botId: string): MmPostRow[];
  incrementAttempts(botId: string, postId: string): number;
  touchChannel(input: {
    channelId: string;
    botId: string;
    channelType: string;
    createAt: number;
    postId: string;
    now: number;
  }): void;
  listChannels(botId: string): MmChannelRow[];
  recordOutbound(input: {
    botId: string;
    conversationId: string;
    requestId: string;
    postId: string;
    channelId: string;
    rootId: string;
    ok: boolean;
    attempts: number;
    error: string;
    createdAt: number;
  }): void;
  stats(): { posts: number; channels: number; outboundOk: number; outboundFailed: number };
  prune(now: number): void;
}

function mapSettingsRow(raw: unknown): MmBotSettingsRow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const row = raw as Record<string, unknown>;
  return {
    bot_id: typeof row.bot_id === 'string' ? row.bot_id : '',
    server_url: typeof row.server_url === 'string' ? row.server_url : '',
    reply_in_thread: Number(row.reply_in_thread ?? 0) !== 0,
    allow_channel_ids: typeof row.allow_channel_ids === 'string' ? row.allow_channel_ids : '',
    allowed_user_ids: typeof row.allowed_user_ids === 'string' ? row.allowed_user_ids : '',
    catch_up: Number(row.catch_up ?? 0) !== 0,
    max_message_chars: Number(row.max_message_chars ?? 0),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  };
}

export function createMmStore(db: DatabaseSync): MmStore {
  // Pre-release drafts used single-column primary keys (post_id / channel_id). Since the plugin
  // has never been published, just drop and recreate those incompatible tables.
  try {
    const postCols = db.prepare('PRAGMA table_info(mm_posts)').all() as Array<{ name?: string }>;
    const channelCols = db.prepare('PRAGMA table_info(mm_channels)').all() as Array<{ name?: string }>;
    const stalePosts = postCols.length > 0 && !(postCols.some((col) => col.name === 'bot_id') && postCols.some((col) => col.name === 'attempts'));
    const staleChannels = channelCols.length > 0 && !channelCols.some((col) => col.name === 'bot_id');
    if (stalePosts || staleChannels) {
      db.exec('DROP TABLE IF EXISTS mm_posts; DROP TABLE IF EXISTS mm_channels; DROP TABLE IF EXISTS mm_outbound;');
    }
  } catch {
    // ignore inspection errors; CREATE TABLE IF NOT EXISTS below is idempotent
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS mm_posts (
      post_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      request_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      channel_id TEXT NOT NULL,
      channel_type TEXT NOT NULL DEFAULT '',
      root_id TEXT NOT NULL DEFAULT '',
      sender_id TEXT NOT NULL DEFAULT '',
      sender_name TEXT NOT NULL DEFAULT '',
      create_at INTEGER NOT NULL DEFAULT 0,
      ingested_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, post_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mm_posts_request ON mm_posts(bot_id, request_id);
    CREATE TABLE IF NOT EXISTS mm_channels (
      channel_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      channel_type TEXT NOT NULL DEFAULT '',
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      last_post_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_id, channel_id)
    );
    CREATE TABLE IF NOT EXISTS mm_outbound (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT '',
      request_id TEXT NOT NULL DEFAULT '',
      post_id TEXT NOT NULL DEFAULT '',
      channel_id TEXT NOT NULL,
      root_id TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mm_bot_settings (
      bot_id TEXT PRIMARY KEY,
      server_url TEXT NOT NULL DEFAULT '',
      reply_in_thread INTEGER NOT NULL DEFAULT 1,
      allow_channel_ids TEXT NOT NULL DEFAULT '',
      allowed_user_ids TEXT NOT NULL DEFAULT '',
      catch_up INTEGER NOT NULL DEFAULT 1,
      max_message_chars INTEGER NOT NULL DEFAULT 4000,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  const getSettingsStmt = db.prepare('SELECT * FROM mm_bot_settings WHERE bot_id = ? LIMIT 1');
  const listSettingsStmt = db.prepare('SELECT * FROM mm_bot_settings ORDER BY bot_id ASC');
  const upsertSettingsStmt = db.prepare(
    `INSERT INTO mm_bot_settings
      (bot_id, server_url, reply_in_thread, allow_channel_ids, allowed_user_ids, catch_up, max_message_chars, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET
       server_url = excluded.server_url,
       reply_in_thread = excluded.reply_in_thread,
       allow_channel_ids = excluded.allow_channel_ids,
       allowed_user_ids = excluded.allowed_user_ids,
       catch_up = excluded.catch_up,
       max_message_chars = excluded.max_message_chars,
       updated_at = excluded.updated_at`,
  );

  const claimStmt = db.prepare(
    `INSERT OR IGNORE INTO mm_posts
      (post_id, bot_id, request_id, channel_id, channel_type, root_id, sender_id, sender_name, create_at, ingested_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const deletePostStmt = db.prepare('DELETE FROM mm_posts WHERE bot_id = ? AND post_id = ?');
  const setRequestStmt = db.prepare('UPDATE mm_posts SET request_id = ? WHERE bot_id = ? AND post_id = ?');
  const findByRequestStmt = db.prepare('SELECT * FROM mm_posts WHERE bot_id = ? AND request_id = ? LIMIT 1');
  const findByPostStmt = db.prepare('SELECT * FROM mm_posts WHERE bot_id = ? AND post_id = ? LIMIT 1');
  const listPendingStmt = db.prepare(
    'SELECT * FROM mm_posts WHERE bot_id = ? AND request_id IS NULL ORDER BY create_at ASC',
  );
  const incrementAttemptsStmt = db.prepare(
    'UPDATE mm_posts SET attempts = attempts + 1 WHERE bot_id = ? AND post_id = ?',
  );
  const getAttemptsStmt = db.prepare('SELECT attempts FROM mm_posts WHERE bot_id = ? AND post_id = ? LIMIT 1');
  const touchChannelStmt = db.prepare(
    `INSERT INTO mm_channels (channel_id, bot_id, channel_type, last_seen_at, last_post_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id, channel_id) DO UPDATE SET
       channel_type = CASE WHEN excluded.channel_type <> '' THEN excluded.channel_type ELSE mm_channels.channel_type END,
       last_seen_at = CASE WHEN excluded.last_seen_at > mm_channels.last_seen_at THEN excluded.last_seen_at ELSE mm_channels.last_seen_at END,
       last_post_id = CASE WHEN excluded.last_seen_at >= mm_channels.last_seen_at THEN excluded.last_post_id ELSE mm_channels.last_post_id END,
       updated_at = excluded.updated_at`,
  );
  const listChannelsStmt = db.prepare('SELECT * FROM mm_channels WHERE bot_id = ? ORDER BY updated_at DESC');
  const insertOutboundStmt = db.prepare(
    `INSERT INTO mm_outbound (bot_id, conversation_id, request_id, post_id, channel_id, root_id, ok, attempts, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const countPostsStmt = db.prepare('SELECT COUNT(*) AS n FROM mm_posts');
  const countChannelsStmt = db.prepare('SELECT COUNT(*) AS n FROM mm_channels');
  const countOutboundOkStmt = db.prepare('SELECT COUNT(*) AS n FROM mm_outbound WHERE ok = 1');
  const countOutboundFailedStmt = db.prepare('SELECT COUNT(*) AS n FROM mm_outbound WHERE ok = 0');
  const prunePostsStmt = db.prepare('DELETE FROM mm_posts WHERE ingested_at < ?');
  const pruneOutboundStmt = db.prepare('DELETE FROM mm_outbound WHERE created_at < ?');

  const countOf = (stmt: ReturnType<DatabaseSync['prepare']>): number => {
    const row = stmt.get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  };

  const getBotSettings = (botId: string): MmBotSettingsRow | undefined =>
    mapSettingsRow(getSettingsStmt.get(botId));

  return {
    getBotSettings,
    listBotSettings() {
      return (listSettingsStmt.all() as unknown[]).map(mapSettingsRow).filter(
        (row): row is MmBotSettingsRow => row !== undefined,
      );
    },
    upsertBotSettings(botId, patch, now) {
      const existing = getBotSettings(botId);
      const defaults = defaultSettings();
      const next: MmBotSettingsRow = {
        bot_id: botId,
        server_url: patch.serverUrl ?? existing?.server_url ?? defaults.serverUrl,
        reply_in_thread: patch.replyInThread ?? existing?.reply_in_thread ?? defaults.replyInThread,
        allow_channel_ids: patch.allowChannelIds ?? existing?.allow_channel_ids ?? defaults.allowChannelIds,
        allowed_user_ids: patch.allowedUserIds ?? existing?.allowed_user_ids ?? defaults.allowedUserIds,
        catch_up: patch.catchUpOnReconnect ?? existing?.catch_up ?? defaults.catchUpOnReconnect,
        max_message_chars: patch.maxMessageChars ?? existing?.max_message_chars ?? defaults.maxMessageChars,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      upsertSettingsStmt.run(
        next.bot_id,
        next.server_url,
        next.reply_in_thread ? 1 : 0,
        next.allow_channel_ids,
        next.allowed_user_ids,
        next.catch_up ? 1 : 0,
        next.max_message_chars,
        next.created_at,
        next.updated_at,
      );
      return next;
    },
    claimPost(input) {
      const res = claimStmt.run(
        input.postId,
        input.botId,
        input.channelId,
        input.channelType,
        input.rootId,
        input.senderId,
        input.senderName,
        input.createAt,
        input.now,
      );
      return Number(res.changes) > 0;
    },
    deletePost(botId, postId) {
      deletePostStmt.run(botId, postId);
    },
    setPostRequestId(botId, postId, requestId) {
      setRequestStmt.run(requestId, botId, postId);
    },
    findPostByRequestId(botId, requestId) {
      return findByRequestStmt.get(botId, requestId) as unknown as MmPostRow | undefined;
    },
    findPostByPostId(botId, postId) {
      return findByPostStmt.get(botId, postId) as unknown as MmPostRow | undefined;
    },
    listPendingClaims(botId) {
      return listPendingStmt.all(botId) as unknown as MmPostRow[];
    },
    incrementAttempts(botId, postId) {
      incrementAttemptsStmt.run(botId, postId);
      const row = getAttemptsStmt.get(botId, postId) as { attempts?: number | bigint } | undefined;
      return Number(row?.attempts ?? 0);
    },
    touchChannel(input) {
      touchChannelStmt.run(
        input.channelId,
        input.botId,
        input.channelType,
        input.createAt,
        input.postId,
        input.now,
      );
    },
    listChannels(botId) {
      return listChannelsStmt.all(botId) as unknown as MmChannelRow[];
    },
    recordOutbound(input) {
      insertOutboundStmt.run(
        input.botId,
        input.conversationId,
        input.requestId,
        input.postId,
        input.channelId,
        input.rootId,
        input.ok ? 1 : 0,
        input.attempts,
        input.error.slice(0, 300),
        input.createdAt,
      );
    },
    stats() {
      return {
        posts: countOf(countPostsStmt),
        channels: countOf(countChannelsStmt),
        outboundOk: countOf(countOutboundOkStmt),
        outboundFailed: countOf(countOutboundFailedStmt),
      };
    },
    prune(now) {
      const cutoff = now - 30 * 24 * 60 * 60 * 1000;
      prunePostsStmt.run(cutoff);
      pruneOutboundStmt.run(cutoff);
    },
  };
}
