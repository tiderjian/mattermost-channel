/**
 * Configuration types, per-Bot settings and binding resolution for the Mattermost channel plugin.
 *
 * Since v0.2.0 every configurable value lives in the per-Bot settings row (`mm_bot_settings`,
 * written through `PUT /bots/:botId/settings`): there is no global plugin configuration any
 * more. The legacy global config fields (`MattermostChannelConfig`) are only read once during
 * the one-time migration performed in `apply()`.
 *
 * A binding maps one pi-bot Bot to one Mattermost Bot account: its settings (server URL,
 * filters, chunking…) plus the token stored in `ctx.secrets` under `token_<botId>`. The legacy
 * `token` secret key is still honoured as an alias for the default Bot.
 */

export const PLUGIN_ID = 'mattermost-channel';
export const CHANNEL_ID = 'mattermost';
/** Legacy default Bot id: only used to resolve the `token` alias and to seed the migration. */
export const DEFAULT_TARGET_BOT_ID = 'default-bot';
export const DEFAULT_TOKEN_KEY = 'token';
export const TOKEN_KEY_PREFIX = 'token_';
export const DEFAULT_MAX_MESSAGE_CHARS = 4000;
export const MIN_MAX_MESSAGE_CHARS = 200;
export const MAX_MAX_MESSAGE_CHARS = 16000;
/** v0.1.0 shipped this host as the global `serverUrl` default; never migrate it as a real address. */
export const LEGACY_PLACEHOLDER_HOST = 'mattermost.example.com';
/** Hard caps so a settings row can never grow into a multi-MB payload on every poll. */
export const MAX_SERVER_URL_LENGTH = 2048;
export const MAX_ID_LIST_LENGTH = 4096;

/** Same pattern as pi-bot's safe bot id (src/domain/secrets.ts SAFE_BOT_ID_RE). */
export const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Legacy global config shape — only read once for the one-time migration. */
export interface MattermostChannelConfig {
  serverUrl?: string;
  targetBotId?: string;
  botUserId?: string;
  botUsername?: string;
  replyInThread?: boolean;
  allowChannelIds?: string;
  allowedUserIds?: string;
  catchUpOnReconnect?: boolean;
  maxMessageChars?: number;
  extraBindings?: string;
}

/** Patch accepted by `store.upsertBotSettings` and `PUT /bots/:botId/settings`. */
export interface MmBotSettingsPatch {
  serverUrl?: string;
  replyInThread?: boolean;
  allowChannelIds?: string;
  allowedUserIds?: string;
  catchUpOnReconnect?: boolean;
  maxMessageChars?: number;
}

/** Row shape of the `mm_bot_settings` table (snake_case, booleans already decoded). */
export interface MmBotSettingsRow {
  bot_id: string;
  server_url: string;
  reply_in_thread: boolean;
  allow_channel_ids: string;
  allowed_user_ids: string;
  catch_up: boolean;
  max_message_chars: number;
  created_at: number;
  updated_at: number;
}

/** Per-Bot settings as used by the plugin (camelCase, raw text lists). */
export interface MmSettings {
  serverUrl: string;
  replyInThread: boolean;
  allowChannelIds: string;
  allowedUserIds: string;
  catchUpOnReconnect: boolean;
  maxMessageChars: number;
}

export interface MmBinding {
  botId: string;
  serverUrl: string;
  tokenKey: string;
  replyInThread: boolean;
  allowChannelIds: string[];
  allowedUserIds: string[];
  catchUp: boolean;
  maxMessageChars: number;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function defaultSettings(): MmSettings {
  return {
    serverUrl: '',
    replyInThread: true,
    allowChannelIds: '',
    allowedUserIds: '',
    catchUpOnReconnect: true,
    maxMessageChars: DEFAULT_MAX_MESSAGE_CHARS,
  };
}

export function settingsFromRow(row: MmBotSettingsRow): MmSettings {
  return {
    serverUrl: normalizeServerUrl(row.server_url),
    replyInThread: Boolean(row.reply_in_thread),
    allowChannelIds: typeof row.allow_channel_ids === 'string' ? row.allow_channel_ids : '',
    allowedUserIds: typeof row.allowed_user_ids === 'string' ? row.allowed_user_ids : '',
    catchUpOnReconnect: Boolean(row.catch_up),
    maxMessageChars: clampInt(
      row.max_message_chars,
      MIN_MAX_MESSAGE_CHARS,
      MAX_MAX_MESSAGE_CHARS,
      DEFAULT_MAX_MESSAGE_CHARS,
    ),
  };
}

export function parseIdList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function secretKeyForBot(botId: string): string {
  const safe = botId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56) || 'bot';
  return `${TOKEN_KEY_PREFIX}${safe}`;
}

/** Trim and strip trailing slashes; never substitutes a placeholder or default server URL. */
export function normalizeServerUrl(raw: unknown): string {
  return text(raw).replace(/\/+$/, '');
}

/**
 * Validate a `serverUrl` value coming from the settings API (empty string = unconfigured).
 * The stored form is `origin + pathname` without trailing slash, so `${serverUrl}/api/v4/...`
 * can never be built from a URL carrying userinfo, a query string or a fragment.
 */
export function validateServerUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'Mattermost 服务器地址必须是字符串' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > MAX_SERVER_URL_LENGTH) {
    return { ok: false, error: `Mattermost 服务器地址过长（最多 ${MAX_SERVER_URL_LENGTH} 字符）` };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: 'Mattermost 服务器地址必须以 http:// 或 https:// 开头' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Mattermost 服务器地址不是合法的 URL' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return { ok: false, error: 'Mattermost 服务器地址不是合法的 URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Mattermost 服务器地址不能包含用户名或密码' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Mattermost 服务器地址不能包含查询参数或 # 片段' };
  }
  return { ok: true, value: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '') };
}

/** Validate a partial settings body for `PUT /bots/:botId/settings`; unknown keys are ignored. */
export function validateBotSettingsPatch(
  body: Record<string, unknown>,
): { ok: true; patch: MmBotSettingsPatch } | { ok: false; error: string } {
  const patch: MmBotSettingsPatch = {};
  if ('serverUrl' in body) {
    const checked = validateServerUrl(body.serverUrl);
    if (!checked.ok) return { ok: false, error: checked.error };
    patch.serverUrl = checked.value;
  }
  if ('replyInThread' in body) {
    if (typeof body.replyInThread !== 'boolean') return { ok: false, error: 'replyInThread 必须是布尔值' };
    patch.replyInThread = body.replyInThread;
  }
  if ('catchUpOnReconnect' in body) {
    if (typeof body.catchUpOnReconnect !== 'boolean') {
      return { ok: false, error: 'catchUpOnReconnect 必须是布尔值' };
    }
    patch.catchUpOnReconnect = body.catchUpOnReconnect;
  }
  if ('allowChannelIds' in body) {
    if (typeof body.allowChannelIds !== 'string') {
      return { ok: false, error: 'allowChannelIds 必须是字符串（逗号或空格分隔）' };
    }
    const value = body.allowChannelIds.trim();
    if (value.length > MAX_ID_LIST_LENGTH) {
      return { ok: false, error: `allowChannelIds 过长（最多 ${MAX_ID_LIST_LENGTH} 字符）` };
    }
    patch.allowChannelIds = value;
  }
  if ('allowedUserIds' in body) {
    if (typeof body.allowedUserIds !== 'string') {
      return { ok: false, error: 'allowedUserIds 必须是字符串（逗号或空格分隔）' };
    }
    const value = body.allowedUserIds.trim();
    if (value.length > MAX_ID_LIST_LENGTH) {
      return { ok: false, error: `allowedUserIds 过长（最多 ${MAX_ID_LIST_LENGTH} 字符）` };
    }
    patch.allowedUserIds = value;
  }
  if ('maxMessageChars' in body) {
    const raw = body.maxMessageChars;
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < MIN_MAX_MESSAGE_CHARS ||
      raw > MAX_MAX_MESSAGE_CHARS
    ) {
      return { ok: false, error: 'maxMessageChars 必须是 200–16000 的整数' };
    }
    patch.maxMessageChars = raw;
  }
  return { ok: true, patch };
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Legacy server URL normalization (prefixes a bare host with http://, keeps '' unconfigured). */
export function normalizeLegacyServerUrl(raw: unknown): string {
  const value = text(raw);
  if (!value) return '';
  const withScheme = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  return withScheme.replace(/\/+$/, '');
}

/**
 * Legacy server URL for the migration: the v0.1.0 placeholder default must not become a real
 * per-Bot `serverUrl` (it would make the plugin keep dialling `mattermost.example.com`).
 */
function migrateLegacyServerUrl(raw: unknown): string {
  const value = normalizeLegacyServerUrl(raw);
  if (!value) return '';
  try {
    if (new URL(value).hostname.toLowerCase() === LEGACY_PLACEHOLDER_HOST) return '';
  } catch {
    // keep the raw legacy value; validation happens when the user saves settings
  }
  return value;
}

/** True when the legacy global config carries at least one value worth migrating. */
export function legacyConfigHasValues(cfg: MattermostChannelConfig): boolean {
  for (const value of Object.values(cfg as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim() !== '') return true;
    if (typeof value === 'number' && Number.isFinite(value)) return true;
    if (typeof value === 'boolean') return true;
  }
  return false;
}

function legacyIdListText(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
      .join(', ');
  }
  return text(raw);
}

/** Resolve the default Bot id from the legacy global `targetBotId` (falls back to the constant). */
export function resolveLegacyDefaultBotId(cfg: MattermostChannelConfig): { botId: string; warning?: string } {
  const raw = text(cfg.targetBotId);
  if (!raw) return { botId: DEFAULT_TARGET_BOT_ID };
  if (!BOT_ID_RE.test(raw)) {
    return {
      botId: DEFAULT_TARGET_BOT_ID,
      warning: `targetBotId '${raw}' 不符合 pi-bot botId 规则，迁移使用默认 ${DEFAULT_TARGET_BOT_ID}`,
    };
  }
  return { botId: raw };
}

export interface LegacySettingsEntry {
  botId: string;
  settings: MmSettings;
}

/**
 * One-time migration source: turn the legacy global config (default binding + extraBindings
 * JSON array) into per-Bot settings rows. Nothing here touches secrets or logs a token.
 */
export function buildLegacySettingsEntries(
  cfg: MattermostChannelConfig,
  defaultBotId: string,
): { entries: LegacySettingsEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  const base: MmSettings = {
    serverUrl: migrateLegacyServerUrl(cfg.serverUrl),
    replyInThread: cfg.replyInThread !== false,
    allowChannelIds: legacyIdListText(cfg.allowChannelIds),
    allowedUserIds: legacyIdListText(cfg.allowedUserIds),
    catchUpOnReconnect: cfg.catchUpOnReconnect !== false,
    maxMessageChars: clampInt(
      cfg.maxMessageChars,
      MIN_MAX_MESSAGE_CHARS,
      MAX_MAX_MESSAGE_CHARS,
      DEFAULT_MAX_MESSAGE_CHARS,
    ),
  };
  const byBot = new Map<string, MmSettings>();
  byBot.set(defaultBotId, base);

  const rawExtra = text(cfg.extraBindings);
  if (rawExtra) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawExtra);
    } catch {
      warnings.push('extraBindings 不是合法 JSON，已忽略');
      parsed = undefined;
    }
    if (parsed !== undefined && !Array.isArray(parsed)) {
      warnings.push('extraBindings 必须是 JSON 数组，已忽略');
    } else if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          warnings.push('extraBindings 含非对象项，已忽略');
          continue;
        }
        const rec = item as Record<string, unknown>;
        const botId = text(rec.botId);
        if (!botId) {
          warnings.push('extraBindings 有一项缺少 botId，已忽略');
          continue;
        }
        if (!BOT_ID_RE.test(botId)) {
          warnings.push(`extraBindings 的 botId '${botId}' 不合法，已忽略`);
          continue;
        }
        if (byBot.has(botId)) {
          warnings.push(`extraBindings 的 botId '${botId}' 与已有绑定重复，已忽略`);
          continue;
        }
        const entryServer = text(rec.serverUrl);
        byBot.set(botId, {
          serverUrl: entryServer ? migrateLegacyServerUrl(entryServer) : base.serverUrl,
          replyInThread: typeof rec.replyInThread === 'boolean' ? rec.replyInThread : base.replyInThread,
          allowChannelIds: rec.allowChannelIds !== undefined ? legacyIdListText(rec.allowChannelIds) : base.allowChannelIds,
          allowedUserIds: rec.allowedUserIds !== undefined ? legacyIdListText(rec.allowedUserIds) : base.allowedUserIds,
          catchUpOnReconnect:
            typeof rec.catchUpOnReconnect === 'boolean' ? rec.catchUpOnReconnect : base.catchUpOnReconnect,
          maxMessageChars:
            rec.maxMessageChars !== undefined
              ? clampInt(rec.maxMessageChars, MIN_MAX_MESSAGE_CHARS, MAX_MAX_MESSAGE_CHARS, base.maxMessageChars)
              : base.maxMessageChars,
        });
      }
    }
  }

  return {
    entries: [...byBot.entries()].map(([botId, settings]) => ({ botId, settings })),
    warnings,
  };
}

/**
 * Token secret key for a Bot: `token_<botId>` wins; for the default Bot the legacy `token`
 * key is still honoured as a fallback alias when `token_<botId>` is absent.
 */
export function tokenKeyForBot(botId: string, secretNames: readonly string[], defaultBotId: string): string {
  const alias = secretKeyForBot(botId);
  if (botId === defaultBotId) {
    if (secretNames.includes(alias)) return alias;
    if (secretNames.includes(DEFAULT_TOKEN_KEY)) return DEFAULT_TOKEN_KEY;
  }
  return alias;
}

export function bindingFromSettings(botId: string, settings: MmSettings, tokenKey: string): MmBinding {
  return {
    botId,
    serverUrl: settings.serverUrl,
    tokenKey,
    replyInThread: settings.replyInThread,
    allowChannelIds: parseIdList(settings.allowChannelIds),
    allowedUserIds: parseIdList(settings.allowedUserIds),
    catchUp: settings.catchUpOnReconnect,
    maxMessageChars: settings.maxMessageChars,
  };
}

/**
 * Binding set = Bots with a settings row ∪ Bots with a `token_<botId>` secret. Bots that only
 * have a token secret get default settings (empty serverUrl → unconfigured, no socket).
 */
export function resolveBindings(
  settingsRows: readonly MmBotSettingsRow[],
  secretNames: readonly string[],
  defaultBotId: string = DEFAULT_TARGET_BOT_ID,
): { bindings: MmBinding[]; warnings: string[] } {
  const warnings: string[] = [];
  const byBot = new Map<string, MmSettings>();
  for (const row of settingsRows) {
    const botId = text(row.bot_id);
    if (!botId) continue;
    if (!BOT_ID_RE.test(botId)) {
      warnings.push(`settings 行 botId '${botId}' 不合法，已忽略`);
      continue;
    }
    byBot.set(botId, settingsFromRow(row));
  }

  for (const rawName of secretNames) {
    const name = text(rawName);
    if (!name.startsWith(TOKEN_KEY_PREFIX)) continue;
    const botId = name.slice(TOKEN_KEY_PREFIX.length);
    if (!botId || byBot.has(botId)) continue;
    if (!BOT_ID_RE.test(botId)) {
      warnings.push(`secret 键 '${name}' 对应的 botId 不合法，已忽略`);
      continue;
    }
    byBot.set(botId, defaultSettings());
  }

  const bindings: MmBinding[] = [];
  for (const [botId, settings] of byBot.entries()) {
    bindings.push(bindingFromSettings(botId, settings, tokenKeyForBot(botId, secretNames, defaultBotId)));
  }
  return { bindings, warnings };
}

function avoidSurrogateSplit(value: string, index: number): number {
  if (index <= 0 || index >= value.length) return index;
  const prev = value.charCodeAt(index - 1);
  const next = value.charCodeAt(index);
  const isHigh = prev >= 0xd800 && prev <= 0xdbff;
  const isLow = next >= 0xdc00 && next <= 0xdfff;
  return isHigh && isLow ? index - 1 : index;
}

/** Split a long reply into Mattermost-safe chunks, preferring newline/space boundaries. */
export function splitMessage(text: string, maxChars: number): string[] {
  const limit = Math.max(50, Math.floor(maxChars));
  if (text.length <= limit) return text.trim() ? [text] : [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.5)) cut = rest.lastIndexOf(' ', limit);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    cut = avoidSurrogateSplit(rest, cut);
    if (cut < 1) cut = 1;
    const head = rest.slice(0, cut).replace(/\s+$/, '');
    if (head) chunks.push(head);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  const tail = rest.replace(/\s+$/, '');
  if (tail) chunks.push(tail);
  return chunks;
}
