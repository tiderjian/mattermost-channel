/**
 * Mattermost channel adapter (Cordis kernel plugin).
 *
 * Inbound: a Mattermost Bot account connects to `/api/v4/websocket`, authenticates with its
 * access token and forwards channel/DM `posted` events into the target pi-bot Bot via
 * `ctx.channels.ingest` (external text is wrapped as untrusted_data by the channel service).
 * Outbound: registers a `mattermost` channel adapter; when the Bot finishes answering an
 * ingested message, `onDeliver` posts the reply back through `POST /api/v4/posts` as the
 * same Mattermost Bot account (thread/root_id aware).
 *
 * Security: the token lives only in `ctx.secrets.scoped(pluginId)` (never in config, logs or
 * HTTP responses), logs/errors are redacted, own/bot/system messages are ignored, and post_id
 * dedup is persisted in the plugin's isolated SQLite so reconnects/restarts neither loop nor
 * duplicate.
 */
import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
import { createPost, errorText, getChannelPosts, getMe, getUser, mmWithRetry, redactSecret } from './api.js';
import {
  BOT_ID_RE,
  CHANNEL_ID,
  DEFAULT_TOKEN_KEY,
  PLUGIN_ID,
  bindingFromSettings,
  buildLegacySettingsEntries,
  defaultSettings,
  legacyConfigHasValues,
  parseIdList,
  resolveBindings,
  resolveLegacyDefaultBotId,
  secretKeyForBot,
  settingsFromRow,
  splitMessage,
  tokenKeyForBot,
  validateBotSettingsPatch,
  type MattermostChannelConfig,
  type MmBinding,
  type MmBotSettingsRow,
  type MmSettings,
} from './config.js';
import { createMmStore, type MmPostRow } from './store.js';
import { MiniWsClient, type WsCloseInfo } from './ws.js';

type BindingStatus =
  | 'unconfigured'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'auth_failed'
  | 'error'
  | 'stopped';

export interface BotSettingsState {
  serverUrl: string;
  replyInThread: boolean;
  allowChannelIds: string;
  allowedUserIds: string;
  catchUpOnReconnect: boolean;
  maxMessageChars: number;
}

/** Per-Bot pairing state returned by `GET /bots/:botId` and the pair/unpair/reconnect endpoints. */
export interface BotBindingState {
  botId: string;
  paired: boolean;
  serverUrl: string;
  botUsername: string | null;
  botUserId: string | null;
  status: BindingStatus;
  lastError: string | null;
  replyInThread: boolean;
  allowChannelIds: string[];
  allowedUserIds: string[];
  catchUp: boolean;
  maxMessageChars: number;
  settings: BotSettingsState;
}

interface BindingRuntime {
  binding: MmBinding;
  token: string;
  status: BindingStatus;
  ws?: MiniWsClient;
  queue: Promise<void>;
  seq: number;
  reconnectAttempts: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  authTimer?: ReturnType<typeof setTimeout>;
  authenticated: boolean;
  identity?: { id: string; username: string };
  identityPromise?: Promise<void>;
  lastIdentityAttempt?: number;
  lastConnectedAt?: number;
  lastEventAt?: number;
  lastError?: string;
  stopped: boolean;
  userNames: Map<string, string>;
}

interface ChannelDeliveryLike {
  botId: string;
  conversationId: string;
  text: string;
  channelId?: string;
  externalMessageId?: string;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
}

const AUTH_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const IDENTITY_RETRY_MS = 30_000;
const MAX_INGEST_ATTEMPTS = 5;

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export default defineKernelPlugin<MattermostChannelConfig>({
  name: PLUGIN_ID,
  inject: ['channels', 'secrets', 'storage', 'http', 'plugins', 'logger'],
  apply(ctx: any, config: MattermostChannelConfig) {
    const log = ctx.logger(PLUGIN_ID);
    const db = ctx.storage.openDb(PLUGIN_ID);
    const store = createMmStore(db);
    const secrets = ctx.secrets.scoped(PLUGIN_ID);
    const runtimes = new Map<string, BindingRuntime>();
    const ownPostIds = new Set<string>();
    let disposed = false;
    let lastWarningsKey = '';

    const now = (): number => Date.now();

    const rememberOwnPost = (postId: string): void => {
      if (!postId) return;
      ownPostIds.add(postId);
      if (ownPostIds.size > 500) {
        const oldest = ownPostIds.values().next().value;
        if (typeof oldest === 'string') ownPostIds.delete(oldest);
      }
    };

    const readConfig = (): MattermostChannelConfig => {
      let live: Record<string, unknown> = {};
      try {
        const view = ctx.plugins.getPlugin(PLUGIN_ID);
        if (view && typeof view === 'object' && view.config && typeof view.config === 'object') {
          live = view.config as Record<string, unknown>;
        }
      } catch {
        // Plugin view is unavailable in dry-run mounts; fall back to the apply-time config.
      }
      return { ...config, ...live } as MattermostChannelConfig;
    };

    // Legacy global config is read exactly once here: the one-time migration copies it into
    // `mm_bot_settings`, and `targetBotId` only decides which Bot owns the legacy `token` alias.
    const legacyConfig = readConfig();
    const legacyDefaultBot = resolveLegacyDefaultBotId(legacyConfig);
    const defaultBotId = legacyDefaultBot.botId;
    if (legacyDefaultBot.warning) log.warn(legacyDefaultBot.warning);

    const readSettings = (botId: string): MmSettings => {
      try {
        const row = store.getBotSettings(botId);
        if (row) return settingsFromRow(row);
      } catch (error) {
        log.warn(`reading settings for bot=${botId} failed: ${errorText(error)}`);
      }
      return defaultSettings();
    };

    /** Set by the last `resolveNow()` call when the settings table could not be read. */
    let lastSettingsReadFailed = false;

    const resolveNow = (): MmBinding[] => {
      let rows: MmBotSettingsRow[] = [];
      lastSettingsReadFailed = false;
      try {
        rows = store.listBotSettings();
      } catch (error) {
        lastSettingsReadFailed = true;
        log.warn(`reading bot settings failed: ${errorText(error)}`);
      }
      let names: string[] = [];
      try {
        names = secrets.list().map((meta: { name: string }) => meta.name);
      } catch (error) {
        log.warn(`listing secrets failed: ${errorText(error)}`);
      }
      const { bindings, warnings } = resolveBindings(rows, names, defaultBotId);
      const key = warnings.join('|');
      if (key !== lastWarningsKey) {
        lastWarningsKey = key;
        for (const warning of warnings) log.warn(warning);
      }
      return bindings;
    };

    /**
     * Fallback plugin scope check mirroring the kernel's `isExtensionEnabledForBot` (used only
     * when the host does not expose `ctx.plugins.isEnabledForBot`): `off` rejects every Bot,
     * `deny` always excludes, `selected` only allows listed Bots. Missing/unreadable plugin view
     * or scope is treated leniently (dry-run mounts, older hosts).
     */
    const fallbackScopeAllowsBot = (botId: string): boolean => {
      let rawScope: unknown;
      try {
        const view = ctx.plugins.getPlugin(PLUGIN_ID);
        if (!view || typeof view !== 'object') return true;
        const viewRec = view as { scope?: unknown; enabled?: unknown };
        if (viewRec.enabled === false) return false;
        rawScope = viewRec.scope;
      } catch {
        return true;
      }
      if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) return true;
      const rec = rawScope as { scope?: unknown; bots?: unknown; deny?: unknown };
      const mode = typeof rec.scope === 'string' ? rec.scope : '';
      if (mode === 'off') return false;
      const deny = Array.isArray(rec.deny) ? rec.deny : [];
      if (deny.includes(botId)) return false;
      if (mode === 'selected') {
        const bots = Array.isArray(rec.bots) ? rec.bots : [];
        return bots.includes(botId);
      }
      return true; // global / unknown scope → allow
    };

    /**
     * Single source of truth for "is this Bot in the plugin's effective scope?".
     * Prefers the host's authoritative `isEnabledForBot` (the same predicate the channel service
     * uses to accept ingest); falls back to the plugin view's `scope` field when the host
     * function is unavailable (dry-run mounts, older hosts).
     */
    let hostScopeCheckUnavailable = false;
    const isBotEnabled = (botId: string): boolean => {
      const plugins = ctx.plugins;
      if (!hostScopeCheckUnavailable && plugins && typeof plugins.isEnabledForBot === 'function') {
        try {
          return Boolean(plugins.isEnabledForBot(PLUGIN_ID, botId));
        } catch (error) {
          // Some hosts expose `isEnabledForBot` as an unbound method (throws on `this`); fall
          // back to the plugin view's scope once instead of warning on every call.
          hostScopeCheckUnavailable = true;
          log.warn(`host isEnabledForBot unavailable, falling back to plugin scope: ${errorText(error)}`);
        }
      }
      return fallbackScopeAllowsBot(botId);
    };

    const listSecretNames = (): string[] => {
      try {
        return secrets.list().map((meta: { name: string }) => meta.name);
      } catch (error) {
        log.warn(`listing secrets failed: ${errorText(error)}`);
        return [];
      }
    };

    const bindingFor = (botId: string): MmBinding => {
      const found = resolveNow().find((binding) => binding.botId === botId);
      if (found) return found;
      // Valid but not-yet-configured Bots still need a full state/binding shape for the API.
      const settings = readSettings(botId);
      const names = listSecretNames();
      return bindingFromSettings(botId, settings, tokenKeyForBot(botId, names, defaultBotId));
    };

    const readSecretToken = (key: string): string => {
      try {
        const value = secrets.get(key);
        return typeof value === 'string' ? value : '';
      } catch (error) {
        log.warn(`reading secret ${key} failed: ${errorText(error)}`);
        return '';
      }
    };

    const isPaired = (binding: MmBinding): boolean => readSecretToken(binding.tokenKey).trim().length > 0;

    const buildBotState = (
      botId: string,
      identityOverride?: { id?: string; username?: string },
    ): BotBindingState => {
      const binding = bindingFor(botId);
      const settings = readSettings(botId);
      const rt = runtimes.get(botId);
      const paired = isPaired(binding);
      const overrideId = typeof identityOverride?.id === 'string' ? identityOverride.id.trim() : '';
      const overrideName = typeof identityOverride?.username === 'string' ? identityOverride.username.trim() : '';
      const botUserId = overrideId || rt?.identity?.id || '';
      const botUsername = overrideName || rt?.identity?.username || '';
      const status: BindingStatus = rt
        ? rt.status
        : !settings.serverUrl
          ? 'unconfigured'
          : paired
            ? 'connecting'
            : 'unconfigured';
      return {
        botId,
        paired,
        serverUrl: settings.serverUrl,
        botUsername: botUsername || null,
        botUserId: botUserId || null,
        status,
        lastError: rt?.lastError ?? null,
        replyInThread: settings.replyInThread,
        allowChannelIds: parseIdList(settings.allowChannelIds),
        allowedUserIds: parseIdList(settings.allowedUserIds),
        catchUp: settings.catchUpOnReconnect,
        maxMessageChars: settings.maxMessageChars,
        settings: {
          serverUrl: settings.serverUrl,
          replyInThread: settings.replyInThread,
          allowChannelIds: settings.allowChannelIds,
          allowedUserIds: settings.allowedUserIds,
          catchUpOnReconnect: settings.catchUpOnReconnect,
          maxMessageChars: settings.maxMessageChars,
        },
      };
    };

    const removeRuntime = (botId: string): void => {
      const rt = runtimes.get(botId);
      if (!rt) return;
      stopRuntime(rt);
      runtimes.delete(botId);
    };

    const createRuntime = (binding: MmBinding, token: string): BindingRuntime => ({
      binding,
      token,
      status: token ? 'connecting' : 'unconfigured',
      queue: Promise.resolve(),
      seq: 0,
      reconnectAttempts: 0,
      authenticated: false,
      stopped: false,
      userNames: new Map(),
    });

    const stopRuntime = (rt: BindingRuntime): void => {
      rt.stopped = true;
      if (rt.reconnectTimer) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = undefined;
      }
      if (rt.authTimer) {
        clearTimeout(rt.authTimer);
        rt.authTimer = undefined;
      }
      const ws = rt.ws;
      rt.ws = undefined;
      if (ws) {
        try {
          ws.close(1000, 'stop');
        } catch {
          // ignore
        }
      }
      rt.status = 'stopped';
    };

    const stopAll = (): void => {
      for (const rt of runtimes.values()) stopRuntime(rt);
      runtimes.clear();
    };

    const enqueue = (rt: BindingRuntime, task: () => Promise<void> | void): void => {
      rt.queue = rt.queue
        .then(async () => {
          if (rt.stopped || disposed) return;
          await task();
        })
        .catch((error) => {
          log.warn(`task failed bot=${rt.binding.botId}: ${redactSecret(errorText(error), rt.token)}`);
        });
    };

    const ensureIdentity = async (rt: BindingRuntime): Promise<void> => {
      if (rt.identity) return;
      if (rt.identityPromise) return rt.identityPromise;
      if (rt.lastIdentityAttempt !== undefined && now() - rt.lastIdentityAttempt < IDENTITY_RETRY_MS) return;
      rt.lastIdentityAttempt = now();
      const pending = (async () => {
        const res = await getMe(rt.binding.serverUrl, rt.token);
        const me = res.ok ? res.data : undefined;
        if (me && typeof me.id === 'string' && me.id) {
          rt.identity = { id: me.id, username: typeof me.username === 'string' ? me.username : '' };
          log.info(`identity bot=${rt.binding.botId} username=${rt.identity.username || '-'} userId=${rt.identity.id}`);
          return;
        }
        log.warn(`users/me failed bot=${rt.binding.botId}: ${res.error ?? 'unknown'}`);
      })().catch((error) => {
        log.warn(`identity lookup error bot=${rt.binding.botId}: ${redactSecret(errorText(error), rt.token)}`);
      });
      rt.identityPromise = pending;
      try {
        await pending;
      } finally {
        if (rt.identityPromise === pending) rt.identityPromise = undefined;
      }
    };

    const scheduleReconnect = (rt: BindingRuntime): void => {
      if (rt.stopped || disposed || rt.reconnectTimer) return;
      const attempt = Math.min(rt.reconnectAttempts, 6);
      const backoff = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** attempt);
      const delay = (rt.status === 'auth_failed' ? MAX_RECONNECT_DELAY_MS : backoff) + Math.floor(Math.random() * 400);
      rt.reconnectAttempts += 1;
      rt.reconnectTimer = setTimeout(() => {
        rt.reconnectTimer = undefined;
        if (!rt.stopped && !disposed) connect(rt);
      }, delay);
      rt.reconnectTimer.unref?.();
    };

    const handleWsClose = (rt: BindingRuntime, ws: MiniWsClient, info: WsCloseInfo): void => {
      if (rt.ws !== ws) return;
      rt.ws = undefined;
      if (rt.authTimer) {
        clearTimeout(rt.authTimer);
        rt.authTimer = undefined;
      }
      if (rt.stopped || disposed) return;
      const wasAuthed = rt.authenticated;
      rt.authenticated = false;
      if (!wasAuthed && rt.status === 'authenticating') {
        // Mattermost closes the socket without a frame when the token is rejected.
        // Keep a more specific auth timeout message if one was already recorded.
        if (!rt.lastError || !rt.lastError.includes('认证超时')) {
          rt.lastError = redactSecret(
            `认证未完成连接被关闭（code=${info.code ?? 0}${info.reason ? ` ${info.reason}` : ''}；可能是 Token 无效）`,
            rt.token,
          );
        }
        rt.status = 'auth_failed';
      } else {
        if (info.error) rt.lastError = redactSecret(info.error, rt.token);
        else if (info.code && info.code !== 1000) {
          rt.lastError = redactSecret(
            `连接关闭（code=${info.code}${info.reason ? ` ${info.reason}` : ''}）`,
            rt.token,
          );
        }
        if (wasAuthed) rt.status = 'reconnecting';
        else if (rt.status !== 'auth_failed') rt.status = 'error';
      }
      scheduleReconnect(rt);
    };

    const sendAuth = (rt: BindingRuntime, ws: MiniWsClient): void => {
      rt.seq += 1;
      const payload = JSON.stringify({
        seq: rt.seq,
        action: 'authentication_challenge',
        data: { token: rt.token },
      });
      if (!ws.sendText(payload)) rt.lastError = '认证请求发送失败';
    };

    const handleWsText = (rt: BindingRuntime, ws: MiniWsClient, text: string): void => {
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.status === 'OK' && msg.seq_reply !== undefined && Number(msg.seq_reply) === rt.seq) {
        if (rt.ws !== ws) return;
        rt.authenticated = true;
        if (rt.authTimer) {
          clearTimeout(rt.authTimer);
          rt.authTimer = undefined;
        }
        rt.status = 'connected';
        rt.reconnectAttempts = 0;
        rt.lastConnectedAt = now();
        rt.lastError = undefined;
        log.info(`connected bot=${rt.binding.botId} server=${rt.binding.serverUrl}`);
        void ensureIdentity(rt).then(() => enqueue(rt, () => catchUp(rt)));
        return;
      }
      if (msg.status === 'FAIL' || msg.event === 'error') {
        const detail =
          typeof msg.message === 'string' && msg.message.trim()
            ? msg.message
            : msg.data && typeof msg.data === 'object' && typeof msg.data.error === 'string'
              ? msg.data.error
              : '';
        rt.lastError = redactSecret(detail || 'Mattermost 返回错误', rt.token);
        if (!rt.authenticated) rt.status = 'auth_failed';
        log.warn(`ws error bot=${rt.binding.botId}: ${rt.lastError}`);
        try {
          ws.close(4002, 'auth failed');
        } catch {
          // ignore
        }
        return;
      }
      if (msg.event === 'hello') return;
      if (msg.event === 'posted' && msg.data && typeof msg.data === 'object') {
        rt.lastEventAt = now();
        const data = msg.data as Record<string, unknown>;
        enqueue(rt, () => handlePosted(rt, data));
      }
    };

    const connect = (rt: BindingRuntime): void => {
      if (rt.stopped || disposed) return;
      if (!isBotEnabled(rt.binding.botId)) {
        removeRuntime(rt.binding.botId);
        return;
      }
      if (!rt.binding.serverUrl) {
        rt.status = 'unconfigured';
        return;
      }
      if (!rt.token) {
        rt.status = 'unconfigured';
        return;
      }
      rt.authenticated = false;
      rt.status = 'connecting';
      const wsUrl = `${rt.binding.serverUrl.replace(/^http/i, 'ws')}/api/v4/websocket`;
      let origin = rt.binding.serverUrl;
      try {
        origin = new URL(rt.binding.serverUrl).origin;
      } catch {
        // keep raw serverUrl as Origin fallback
      }
      const ws = new MiniWsClient({
        url: wsUrl,
        headers: { Origin: origin },
        handshakeTimeoutMs: 15_000,
        onOpen: () => {
          if (rt.ws !== ws) return;
          rt.status = 'authenticating';
          sendAuth(rt, ws);
          if (rt.authTimer) clearTimeout(rt.authTimer);
          rt.authTimer = setTimeout(() => {
            if (rt.ws === ws && !rt.authenticated) {
              rt.lastError = `Mattermost 认证超时（${AUTH_TIMEOUT_MS / 1000} 秒）`;
              log.warn(`auth timeout bot=${rt.binding.botId}`);
              try {
                ws.close(4001, 'auth timeout');
              } catch {
                // ignore
              }
            }
          }, AUTH_TIMEOUT_MS);
          rt.authTimer.unref?.();
        },
        onText: (text) => handleWsText(rt, ws, text),
        onClose: (info) => handleWsClose(rt, ws, info),
      });
      rt.ws = ws;
      try {
        ws.connect();
      } catch (error) {
        rt.ws = undefined;
        rt.lastError = redactSecret(errorText(error), rt.token);
        scheduleReconnect(rt);
      }
    };

    const resolveUserName = async (rt: BindingRuntime, userId: string): Promise<string> => {
      const clean = userId.trim();
      if (!clean) return '';
      const cached = rt.userNames.get(clean);
      if (cached) return cached;
      const res = await getUser(rt.binding.serverUrl, rt.token, clean);
      const username = res.ok && res.data && typeof res.data.username === 'string' ? res.data.username.trim() : '';
      const label = username ? `@${username}` : '';
      if (label) rt.userNames.set(clean, label);
      return label;
    };

    const processPost = async (
      rt: BindingRuntime,
      post: Record<string, unknown>,
      channelType: string,
      senderNameHint: string,
    ): Promise<void> => {
      const botId = rt.binding.botId;
      if (!isBotEnabled(botId)) {
        // Scope shrank while the runtime was live: drop it before attempting ingest (the
        // channel service would reject ingest and retries would exhaust and drop the post).
        removeRuntime(botId);
        return;
      }
      const postId = textOf(post.id);
      const channelId = textOf(post.channel_id);
      if (!postId || !channelId) return;
      if (ownPostIds.has(postId)) return; // just-sent bot reply echoed back over WS
      if (textOf(post.type)) return; // system messages (joins, headers, …)
      const props =
        post.props && typeof post.props === 'object' && !Array.isArray(post.props)
          ? (post.props as Record<string, unknown>)
          : {};
      if (String(props.from_bot ?? '') === 'true' || String(props.from_webhook ?? '') === 'true') return;
      const userId = textOf(post.user_id);
      await ensureIdentity(rt);
      const botUserId = rt.identity?.id ?? '';
      if (botUserId && userId && userId === botUserId) return; // own message → no loop
      if (rt.binding.allowedUserIds.length > 0 && !rt.binding.allowedUserIds.includes(userId)) return;
      if (rt.binding.allowChannelIds.length > 0 && !rt.binding.allowChannelIds.includes(channelId)) return;
      const message = typeof post.message === 'string' ? post.message : '';
      if (!message.trim()) return;
      const rootId = textOf(post.root_id);
      const createAtRaw = Number(post.create_at);
      const createAt = Number.isFinite(createAtRaw) && createAtRaw > 0 ? createAtRaw : now();
      const senderName = senderNameHint || rt.userNames.get(userId) || (await resolveUserName(rt, userId)) || (userId ? `@${userId}` : 'mattermost-user');
      const claimed = store.claimPost({
        postId,
        botId,
        channelId,
        channelType,
        rootId,
        senderId: userId,
        senderName,
        createAt,
        now: now(),
      });
      if (!claimed) {
        // Either a duplicate (already ingested and settled) or a pending retry: a previous attempt
        // failed or crashed after the claim, leaving request_id NULL. Settled rows are skipped;
        // pending rows are retried in place.
        const existing = store.findPostByPostId(botId, postId);
        if (!existing || existing.request_id !== null) return;
      }
      const summary = `[mattermost] ${senderName}: ${message}`
        .replace(/[\r\n\v\f\0\u0085\u2028\u2029]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
      const pluginData: Record<string, unknown> = {
        mattermostPostId: postId,
        mattermostChannelId: channelId,
      };
      if (channelType) pluginData.mattermostChannelType = channelType;
      if (rootId) pluginData.mattermostRootId = rootId;
      const entryData: Record<string, unknown> = {
        pluginId: PLUGIN_ID,
        channelId: CHANNEL_ID,
        senderName,
        ...(userId ? { senderId: userId } : {}),
        externalMessageId: postId,
        summary,
        at: createAt,
        mattermostChannelId: channelId,
        ...(channelType ? { mattermostChannelType: channelType } : {}),
        ...(rootId ? { mattermostRootId: rootId } : {}),
        pluginData,
      };
      let result: any;
      try {
        result = await ctx.channels.ingest({
          pluginId: PLUGIN_ID,
          channelId: CHANNEL_ID,
          botId,
          text: message,
          senderName,
          ...(userId ? { senderId: userId } : {}),
          externalMessageId: postId,
          at: createAt,
          entryData,
        });
      } catch (error) {
        // Keep the claim (request_id NULL) so catch-up/next WS event retries this post;
        // the channel watermark is only advanced after a successful ingest.
        const attempts = store.incrementAttempts(botId, postId);
        rt.lastError = redactSecret(errorText(error), rt.token);
        rt.lastError = `消息注入异常（第 ${attempts}/${MAX_INGEST_ATTEMPTS} 次）：${rt.lastError}`;
        log.warn(`ingest error bot=${botId} post=${postId}: ${rt.lastError}`);
        if (attempts >= MAX_INGEST_ATTEMPTS) {
          store.deletePost(botId, postId);
          log.error(`ingest dropped bot=${botId} post=${postId}: exceeded ${MAX_INGEST_ATTEMPTS} attempts`);
        }
        return;
      }
      if (!result || result.ok !== true) {
        const code = result?.code ?? 'unknown';
        const attempts = store.incrementAttempts(botId, postId);
        rt.lastError = `消息注入被拒绝（${code}，第 ${attempts}/${MAX_INGEST_ATTEMPTS} 次）`;
        log.warn(`ingest rejected bot=${botId} post=${postId} code=${code} attempts=${attempts}`);
        if (attempts >= MAX_INGEST_ATTEMPTS) {
          store.deletePost(botId, postId);
          rt.lastError = `消息注入多次被拒已丢弃（最后错误：${code}）`;
          log.error(`ingest dropped bot=${botId} post=${postId}: rejected ${attempts} times, last code=${code}`);
        }
        return;
      }
      // Only advance the channel watermark after a successful ingest. An empty request id marks a
      // host-deduplicated ingest as settled (delivery then falls back to externalMessageId).
      if (rt.lastError && rt.lastError.startsWith('消息注入')) rt.lastError = undefined;
      store.setPostRequestId(botId, postId, typeof result.requestId === 'string' ? result.requestId : '');
      store.touchChannel({ channelId, botId, channelType, createAt, postId, now: now() });
      rt.lastEventAt = now();
      log.info(
        `ingested bot=${botId} post=${postId} channel=${channelId}${result.deduplicated ? ' dedup=true' : ''}`,
      );
    };

    const handlePosted = async (rt: BindingRuntime, data: Record<string, unknown>): Promise<void> => {
      const rawPost = data.post;
      let post: Record<string, unknown>;
      if (typeof rawPost === 'string') {
        try {
          const parsed = JSON.parse(rawPost);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          post = parsed as Record<string, unknown>;
        } catch {
          return;
        }
      } else if (rawPost && typeof rawPost === 'object' && !Array.isArray(rawPost)) {
        post = rawPost as Record<string, unknown>;
      } else {
        return;
      }
      const channelType = textOf(data.channel_type);
      const senderName = textOf(data.sender_name);
      const userId = textOf(post.user_id);
      if (userId && senderName) rt.userNames.set(userId, senderName);
      await processPost(rt, post, channelType, senderName);
    };

    const catchUp = async (rt: BindingRuntime): Promise<void> => {
      if (rt.stopped || disposed || !rt.binding.catchUp) return;
      const botId = rt.binding.botId;
      if (!isBotEnabled(botId)) {
        // Scope shrank while the runtime was live: stop catching up/ingesting for this Bot.
        removeRuntime(botId);
        return;
      }
      await ensureIdentity(rt);
      const channels = store.listChannels(botId);
      const pending = store.listPendingClaims(botId);
      const channelIds = new Set<string>();
      for (const channel of channels) channelIds.add(channel.channel_id);
      for (const row of pending) channelIds.add(row.channel_id);
      for (const channelId of channelIds) {
        if (rt.stopped || disposed) return;
        if (rt.binding.allowChannelIds.length > 0 && !rt.binding.allowChannelIds.includes(channelId)) continue;
        const channel = channels.find((item) => item.channel_id === channelId);
        const pendingInChannel = pending.filter((row) => row.channel_id === channelId);
        let since = channel && Number(channel.last_seen_at) > 0 ? Math.max(0, Number(channel.last_seen_at) - 1000) : 0;
        if (pendingInChannel.length > 0) {
          const oldest = Math.min(...pendingInChannel.map((row) => Number(row.create_at) || 0));
          const pendingSince = Math.max(1, oldest - 1000);
          since = since > 0 ? Math.min(since, pendingSince) : pendingSince;
        }
        if (since <= 0) continue; // no watermark and no pending retry for this channel
        const res = await getChannelPosts(rt.binding.serverUrl, rt.token, channelId, since);
        if (!res.ok) {
          log.warn(`catch-up failed bot=${botId} channel=${channelId}: ${res.error ?? 'unknown'}`);
          continue;
        }
        const postsMap = res.data && typeof res.data === 'object' ? res.data.posts : undefined;
        const rawPosts = postsMap && typeof postsMap === 'object' ? Object.values(postsMap) : [];
        const posts = rawPosts
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
          .sort((a, b) => Number(a.create_at ?? 0) - Number(b.create_at ?? 0));
        let scanned = 0;
        for (const post of posts) {
          if (rt.stopped || disposed) return;
          const postId = textOf(post.id);
          if (!postId) continue;
          const existing = store.findPostByPostId(botId, postId);
          if (existing && existing.request_id !== null) continue; // already ingested and settled
          await processPost(rt, post, channel?.channel_type || '', '');
          scanned += 1;
        }
        if (scanned > 0) {
          log.info(`catch-up bot=${botId} channel=${channelId} scanned=${scanned}`);
        }
      }
    };

    const onDeliver = async (reply: ChannelDeliveryLike): Promise<void> => {
      if (disposed) return;
      if (!isBotEnabled(reply.botId)) return;
      const rt = runtimes.get(reply.botId);
      if (!rt || !rt.token) {
        log.warn(`delivery skipped: no active binding for bot=${reply.botId}`);
        return;
      }
      const requestId = reply.metadata && typeof reply.metadata.requestId === 'string' ? reply.metadata.requestId : '';
      let row: MmPostRow | undefined;
      if (requestId) row = store.findPostByRequestId(reply.botId, requestId);
      if (!row && reply.externalMessageId) row = store.findPostByPostId(reply.botId, reply.externalMessageId);
      if (!row && reply.replyToMessageId) row = store.findPostByPostId(reply.botId, reply.replyToMessageId);
      if (!row) {
        log.warn(`delivery skipped: no inbound mapping bot=${reply.botId} requestId=${requestId || '-'}`);
        return;
      }
      if (row.bot_id !== reply.botId) return;
      const chunks = splitMessage(typeof reply.text === 'string' ? reply.text : '', rt.binding.maxMessageChars);
      if (chunks.length === 0) return;
      const isDm = row.channel_type === 'D';
      const rootId = row.root_id ? row.root_id : rt.binding.replyInThread && !isDm ? row.post_id : '';
      let okAll = true;
      let sentChunks = 0;
      let attemptsTotal = 0;
      let lastError = '';
      for (const chunk of chunks) {
        const body = {
          channel_id: row.channel_id,
          message: chunk,
          ...(rootId ? { root_id: rootId } : {}),
        };
        const { result, attempts } = await mmWithRetry(() => createPost(rt.binding.serverUrl, rt.token, body));
        attemptsTotal += attempts;
        if (!result.ok) {
          okAll = false;
          lastError = redactSecret(result.error ?? 'unknown', rt.token);
          break;
        }
        sentChunks += 1;
        const createdId = result.data && typeof result.data.id === 'string' ? result.data.id : '';
        if (createdId) rememberOwnPost(createdId);
      }
      if (okAll) rt.lastError = undefined;
      store.recordOutbound({
        botId: reply.botId,
        conversationId: reply.conversationId ?? '',
        requestId,
        postId: row.post_id,
        channelId: row.channel_id,
        rootId,
        ok: okAll,
        attempts: attemptsTotal,
        error: lastError,
        createdAt: now(),
      });
      if (!okAll) {
        const detail = `回复发送失败（已发送 ${sentChunks}/${chunks.length} 段）：${lastError}`;
        rt.lastError = detail;
        log.warn(`delivery failed bot=${reply.botId} post=${row.post_id} channel=${row.channel_id}: ${detail}`);
        throw new Error(`Mattermost 发送失败（已发送 ${sentChunks}/${chunks.length} 段）：${lastError}`);
      }
      log.info(
        `delivered bot=${reply.botId} post=${row.post_id} channel=${row.channel_id} chunks=${chunks.length}`,
      );
    };

    const buildStatus = () => ({
      ok: true,
      pluginId: PLUGIN_ID,
      channelId: CHANNEL_ID,
      adapters: ctx.channels.listAdapters(),
      bindings: resolveNow()
        .filter((binding) => isBotEnabled(binding.botId))
        .map((binding) => {
          const rt = runtimes.get(binding.botId);
          let hasToken = Boolean(rt?.token);
          try {
            hasToken = String(secrets.get(binding.tokenKey) ?? '').trim().length > 0;
          } catch {
            // keep runtime-derived fallback
          }
          return {
            botId: binding.botId,
            serverUrl: binding.serverUrl,
            status: rt ? rt.status : 'unconfigured',
            connected: rt?.status === 'connected',
            hasToken,
            tokenKey: binding.tokenKey,
            botUserId: rt?.identity?.id ?? null,
            botUsername: rt?.identity?.username ?? null,
            replyInThread: binding.replyInThread,
            allowChannelIds: binding.allowChannelIds,
            allowedUserIds: binding.allowedUserIds,
            catchUpOnReconnect: binding.catchUp,
            lastConnectedAt: rt?.lastConnectedAt ?? null,
            lastEventAt: rt?.lastEventAt ?? null,
            lastError: rt?.lastError ?? null,
          };
        }),
      stats: store.stats(),
    });

    /** Settings/pairing bodies are tiny; refuse oversized ones before parsing. */
    const MAX_BODY_BYTES = 64 * 1024;
    const isOversizedBody = (c: any): boolean => {
      try {
        const raw = c.req.header('content-length');
        const len = typeof raw === 'string' ? Number(raw) : Number.NaN;
        return Number.isFinite(len) && len > MAX_BODY_BYTES;
      } catch {
        return false;
      }
    };

    const readJsonObject = async (c: any): Promise<Record<string, unknown> | null> => {
      try {
        const raw = await c.req.json();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
      } catch {
        // invalid or empty body
      }
      return null;
    };

    const api = new Hono();

    const botIdParamOrError = (c: any): string | Response => {
      const raw = c.req.param('botId');
      const botId = typeof raw === 'string' ? raw : '';
      if (!BOT_ID_RE.test(botId)) {
        return c.json({ ok: false, error: 'botId 不合法：只允许小写字母、数字和连字符（1–40 字符）' }, 400);
      }
      if (!isBotEnabled(botId)) {
        return c.json({ ok: false, code: 'scope_denied', error: '插件未对该 Bot 启用' }, 403);
      }
      return botId;
    };

    api.get('/status', (c: any) => c.json(buildStatus()));

    api.get('/bots/:botId', (c: any) => {
      const botId = botIdParamOrError(c);
      if (typeof botId !== 'string') return botId;
      return c.json({ ok: true, state: buildBotState(botId) });
    });

    api.post('/bots/:botId/pair', async (c: any) => {
      const botId = botIdParamOrError(c);
      if (typeof botId !== 'string') return botId;
      const settings = readSettings(botId);
      if (!settings.serverUrl) {
        return c.json({ ok: false, error: '请先填写并保存 Mattermost 服务器地址' }, 400);
      }
      const body = await readJsonObject(c);
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      if (token.length < 8) return c.json({ ok: false, error: 'Token 不能为空，且长度至少 8 位' }, 400);
      const res = await getMe(settings.serverUrl, token);
      if (!res.ok) {
        return c.json({ ok: false, error: `Token 校验失败：${redactSecret(res.error ?? 'unknown', token)}` }, 400);
      }
      const me = (res.data ?? {}) as unknown as Record<string, unknown>;
      if (me.is_bot !== true) {
        return c.json({ ok: false, error: '需要 Mattermost Bot 账号的 Access Token（该 Token 不是 Bot 账号）' }, 400);
      }
      const meId = typeof me.id === 'string' ? me.id.trim() : '';
      const meUsername = typeof me.username === 'string' ? me.username.trim() : '';
      const key = secretKeyForBot(botId);
      const label = `Mattermost bot token: ${botId}`.slice(0, 64);
      const previous = readSecretToken(key);
      try {
        secrets.set(key, token, label);
        if (botId === defaultBotId) {
          // Write the legacy `token` alias after the per-Bot key; if this second write fails,
          // restore the previous per-Bot token so an already working pairing is never lost.
          try {
            secrets.set(DEFAULT_TOKEN_KEY, token, label);
          } catch (error) {
            try {
              if (previous) secrets.set(key, previous, label);
              else secrets.delete(key);
            } catch {
              // ignore rollback failure
            }
            return c.json({ ok: false, error: redactSecret(errorText(error), token) }, 400);
          }
        }
      } catch (error) {
        return c.json({ ok: false, error: redactSecret(errorText(error), token) }, 400);
      }
      restartBot(botId);
      const rt = runtimes.get(botId);
      if (rt && meId) rt.identity = { id: meId, username: meUsername };
      log.info(`paired bot=${botId}`);
      return c.json({ ok: true, state: buildBotState(botId, { id: meId, username: meUsername }) });
    });

    api.post('/bots/:botId/unpair', (c: any) => {
      const botId = botIdParamOrError(c);
      if (typeof botId !== 'string') return botId;
      try {
        secrets.delete(secretKeyForBot(botId));
        if (botId === defaultBotId) secrets.delete(DEFAULT_TOKEN_KEY);
      } catch (error) {
        return c.json({ ok: false, error: redactSecret(errorText(error)) }, 400);
      }
      removeRuntime(botId);
      // Unpairing only removes token secrets: the settings row is kept so the user does not
      // lose their configuration. startAll recomputes bindings from settings ∪ token secrets.
      startAll();
      log.info(`unpaired bot=${botId}`);
      return c.json({ ok: true, state: buildBotState(botId) });
    });

    api.post('/bots/:botId/reconnect', (c: any) => {
      const botId = botIdParamOrError(c);
      if (typeof botId !== 'string') return botId;
      const binding = bindingFor(botId);
      if (!isPaired(binding)) return c.json({ ok: false, error: '尚未配对' }, 400);
      restartBot(botId);
      return c.json({ ok: true, state: buildBotState(botId) });
    });

    api.put('/bots/:botId/settings', async (c: any) => {
      const botId = botIdParamOrError(c);
      if (typeof botId !== 'string') return botId;
      if (isOversizedBody(c)) return c.json({ ok: false, error: '请求体过大' }, 413);
      const body = await readJsonObject(c);
      if (!body) return c.json({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
      const checked = validateBotSettingsPatch(body);
      if (!checked.ok) return c.json({ ok: false, error: checked.error }, 400);
      try {
        store.upsertBotSettings(botId, checked.patch, now());
      } catch (error) {
        return c.json({ ok: false, error: redactSecret(errorText(error)) }, 400);
      }
      // startAll reconciles the whole binding set: a runtime whose serverUrl (or token) changed
      // is stopped and reconnected with a fresh socket/origin/identity, every other Bot keeps
      // its socket, and parameter-only changes just refresh this Bot's binding in place.
      startAll();
      log.info(`settings saved bot=${botId}`);
      return c.json({ ok: true, state: buildBotState(botId) });
    });

    const startAll = (): void => {
      if (disposed) return;
      // Scope is authoritative here too: out-of-scope bindings get no runtime, no socket and
      // no ingest (the channel service would reject ingest for them anyway).
      const all = resolveNow();
      if (lastSettingsReadFailed) {
        // Settings table unreadable: keep every running socket instead of reconciling against
        // an empty binding set (which would drop all Bots' connections).
        log.warn('skipping startAll: bot settings are unreadable');
        return;
      }
      const wanted = all.filter((binding) => isBotEnabled(binding.botId) && Boolean(binding.serverUrl));
      const wantedByBot = new Map(wanted.map((binding) => [binding.botId, binding]));
      for (const [botId, rt] of Array.from(runtimes.entries())) {
        const next = wantedByBot.get(botId);
        let nextToken: string | undefined;
        if (next) {
          try {
            nextToken = secrets.get(next.tokenKey);
          } catch {
            nextToken = undefined;
          }
        }
        if (!next || nextToken !== rt.token || next.serverUrl !== rt.binding.serverUrl) {
          stopRuntime(rt);
          runtimes.delete(botId);
        } else {
          rt.binding = next;
        }
      }
      for (const binding of wanted) {
        if (runtimes.has(binding.botId)) continue;
        let token = '';
        try {
          token = secrets.get(binding.tokenKey) ?? '';
        } catch (error) {
          log.warn(`reading secret ${binding.tokenKey} failed: ${errorText(error)}`);
        }
        const rt = createRuntime(binding, token);
        runtimes.set(binding.botId, rt);
        if (token) connect(rt);
      }
    };

    /** Reconnect a single Bot without disturbing the other bindings' sockets. */
    const restartBot = (botId: string): void => {
      removeRuntime(botId);
      startAll();
    };

    ctx.effect(() => ctx.channels.registerAdapter(PLUGIN_ID, { channelId: CHANNEL_ID, onDeliver }));
    ctx.effect(() => ctx.http.mountApi(PLUGIN_ID, api));
    const migrateLegacySettings = (): void => {
      let existing: MmBotSettingsRow[] = [];
      try {
        existing = store.listBotSettings();
      } catch (error) {
        log.warn(`reading bot settings for migration failed: ${errorText(error)}`);
        return;
      }
      if (existing.length > 0) return;
      // Nothing to migrate (fresh install: no legacy config and no legacy token secret) leaves
      // the table empty, so a later upgrade still migrates a legacy config filled in meanwhile.
      let secretNames: string[] = [];
      try {
        secretNames = secrets.list().map((meta: { name: string }) => meta.name);
      } catch (error) {
        log.warn(`listing secrets for migration failed: ${errorText(error)}`);
      }
      const hasLegacyToken =
        secretNames.includes(DEFAULT_TOKEN_KEY) || secretNames.includes(secretKeyForBot(defaultBotId));
      if (!legacyConfigHasValues(legacyConfig) && !hasLegacyToken) {
        log.info('no legacy Mattermost config or token to migrate');
        return;
      }
      const { entries, warnings } = buildLegacySettingsEntries(legacyConfig, defaultBotId);
      for (const warning of warnings) log.warn(warning);
      const ts = now();
      for (const entry of entries) {
        try {
          store.upsertBotSettings(entry.botId, entry.settings, ts);
        } catch (error) {
          log.warn(`migrating settings bot=${entry.botId} failed: ${errorText(error)}`);
        }
      }
      log.info(
        `migrated bot settings from legacy config bots=${entries.map((entry) => entry.botId).join(',') || '-'}`,
      );
    };

    ctx.effect(() => {
      migrateLegacySettings();
      try {
        store.prune(now());
      } catch (error) {
        log.warn(`prune failed: ${errorText(error)}`);
      }
      startAll();
      return () => {
        disposed = true;
        stopAll();
      };
    });

    log.info(`ready channel=${CHANNEL_ID}`);
  },
});
