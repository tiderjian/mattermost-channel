/**
 * Mattermost 选项卡的纯逻辑（不依赖 React / DOM，便于单测）：
 * 状态文案、Bot 身份、失败归类、settings 兜底推导与表单草稿合并。
 */
import { MATTERMOST_COPY, MATTERMOST_STATUS_LABELS } from './copy';
import type { MattermostSettings, MattermostState } from './types';

export type MattermostStatusTone = 'neutral' | 'success' | 'warning' | 'danger';

/** 连接状态的中文文案；未知/空值给出可读兜底。 */
export function formatMattermostStatus(status: unknown): string {
  if (typeof status !== 'string' || status === '') return MATTERMOST_COPY.emptyValue;
  return (MATTERMOST_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function mattermostStatusTone(status: unknown): MattermostStatusTone {
  switch (status) {
    case 'connected':
      return 'success';
    case 'connecting':
    case 'authenticating':
    case 'reconnecting':
      return 'warning';
    case 'auth_failed':
    case 'error':
      return 'danger';
    default:
      return 'neutral';
  }
}

/** Mattermost Bot 显示名：优先 `@username`，username 为空时退回 userId。 */
export function mattermostBotIdentity(
  state: Pick<MattermostState, 'botUsername' | 'botUserId'>,
): string {
  const username = typeof state.botUsername === 'string' ? state.botUsername.trim() : '';
  if (username) return username.startsWith('@') ? username : `@${username}`;
  const userId = typeof state.botUserId === 'string' ? state.botUserId.trim() : '';
  return userId || MATTERMOST_COPY.emptyValue;
}

/** 旧响应里的 ID 数组 → 表单原始文本（逗号连接，空数组 = ''）。 */
function joinLegacyIds(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => id !== '')
    .join(',');
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readMaxMessageChars(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 后端 state → 可编辑设置。`state.settings` 优先；旧响应没有 `settings`（或字段类型不对）时
 * 逐字段退回旧字段推导：`serverUrl` / `replyInThread` / `allowChannelIds.join(',')` /
 * `allowedUserIds.join(',')` / `catchUp` / `maxMessageChars`，缺省值对齐后端（线程回复 true、
 * 重连补拉 true、单条上限 4000）。
 */
export function resolveMattermostSettings(state: MattermostState): MattermostSettings {
  const legacy: MattermostSettings = {
    serverUrl: typeof state.serverUrl === 'string' ? state.serverUrl : '',
    replyInThread: readBoolean(state.replyInThread, true),
    allowChannelIds: joinLegacyIds(state.allowChannelIds),
    allowedUserIds: joinLegacyIds(state.allowedUserIds),
    catchUpOnReconnect: readBoolean(state.catchUp, true),
    maxMessageChars: readMaxMessageChars(state.maxMessageChars, 4000),
  };
  const raw = state.settings;
  if (!raw || typeof raw !== 'object') return legacy;
  const record = raw as unknown as Record<string, unknown>;
  return {
    serverUrl: typeof record.serverUrl === 'string' ? record.serverUrl : legacy.serverUrl,
    replyInThread: readBoolean(record.replyInThread, legacy.replyInThread),
    allowChannelIds:
      typeof record.allowChannelIds === 'string' ? record.allowChannelIds : legacy.allowChannelIds,
    allowedUserIds:
      typeof record.allowedUserIds === 'string' ? record.allowedUserIds : legacy.allowedUserIds,
    catchUpOnReconnect: readBoolean(record.catchUpOnReconnect, legacy.catchUpOnReconnect),
    maxMessageChars: readMaxMessageChars(record.maxMessageChars, legacy.maxMessageChars),
  };
}

/** 设置表单草稿：`maxMessageChars` 以字符串承载，避免输入中间态被数字转换吞掉。 */
export interface MattermostSettingsDraft {
  serverUrl: string;
  replyInThread: boolean;
  allowChannelIds: string;
  allowedUserIds: string;
  catchUpOnReconnect: boolean;
  maxMessageChars: string;
}

export function mattermostSettingsToDraft(settings: MattermostSettings): MattermostSettingsDraft {
  return {
    serverUrl: settings.serverUrl,
    replyInThread: settings.replyInThread,
    allowChannelIds: settings.allowChannelIds,
    allowedUserIds: settings.allowedUserIds,
    catchUpOnReconnect: settings.catchUpOnReconnect,
    maxMessageChars: String(settings.maxMessageChars),
  };
}

/**
 * 表单草稿 → `PUT /bots/:botId/settings` 的 body（全量 6 字段）。
 * `maxMessageChars` 不是数字/空时按 0 提交，由后端的 200–16000 范围校验返回 400 文案，
 * 前端不另立一套校验。
 */
export function mattermostDraftToSettings(draft: MattermostSettingsDraft): MattermostSettings {
  const parsed = Number(draft.maxMessageChars.trim());
  return {
    serverUrl: draft.serverUrl.trim(),
    replyInThread: draft.replyInThread,
    allowChannelIds: draft.allowChannelIds.trim(),
    allowedUserIds: draft.allowedUserIds.trim(),
    catchUpOnReconnect: draft.catchUpOnReconnect,
    maxMessageChars: Number.isFinite(parsed) ? parsed : 0,
  };
}

/**
 * 轮询 / 写入后的 state 刷新草稿：只有**未被用户改动**（草稿 === 上一次后端值）的字段才跟随新的
 * 后端值；用户改过但还没保存的字段原样保留。
 */
export function mergeMattermostSettingsDraft(
  draft: MattermostSettingsDraft,
  previous: MattermostSettings,
  next: MattermostSettings,
): MattermostSettingsDraft {
  const prev = mattermostSettingsToDraft(previous);
  const nextDraft = mattermostSettingsToDraft(next);
  return {
    serverUrl: draft.serverUrl === prev.serverUrl ? nextDraft.serverUrl : draft.serverUrl,
    replyInThread:
      draft.replyInThread === prev.replyInThread ? nextDraft.replyInThread : draft.replyInThread,
    allowChannelIds:
      draft.allowChannelIds === prev.allowChannelIds
        ? nextDraft.allowChannelIds
        : draft.allowChannelIds,
    allowedUserIds:
      draft.allowedUserIds === prev.allowedUserIds
        ? nextDraft.allowedUserIds
        : draft.allowedUserIds,
    catchUpOnReconnect:
      draft.catchUpOnReconnect === prev.catchUpOnReconnect
        ? nextDraft.catchUpOnReconnect
        : draft.catchUpOnReconnect,
    maxMessageChars:
      draft.maxMessageChars === prev.maxMessageChars
        ? nextDraft.maxMessageChars
        : draft.maxMessageChars,
  };
}

/** 已保存的 `settings.serverUrl` 非空才允许配对（前端禁用同源判据，容器也用同一函数兜底）。 */
export function mattermostServerUrlReady(state: MattermostState | null): boolean {
  if (!state) return false;
  return resolveMattermostSettings(state).serverUrl.trim() !== '';
}

/**
 * `GET /bots/:botId` 与写接口的 403 `{ ok:false, code:'scope_denied', error:'插件未对该 Bot 启用' }`
 * 经宿主 `api()` 抛出后会带 `code` / `status` / 服务端原话 message。
 * 只认明确的 scope_denied 标记（code 或错误/文案里的 scope_denied、停用原话）；
 * 不带 code 的 403 按普通失败展示服务端原话，避免把其它 403 误判成插件未启用。
 */
export function isScopeDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; message?: unknown; error?: unknown };
  if (record.code === 'scope_denied') return true;
  return [record.message, record.error].some(
    (text) =>
      typeof text === 'string' &&
      (/\bscope_denied\b/.test(text) || text.includes('插件未对该 Bot 启用')),
  );
}

/** 取服务端原话（`api()` 抛出的 Error.message 就是后端 `error` 字段）。 */
export function mattermostErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  if (typeof error === 'string' && error.trim() !== '') return error;
  return MATTERMOST_COPY.requestFailed;
}

export type MattermostFailure =
  | { kind: 'denied' }
  | { kind: 'error'; message: string };

/** 把一次请求失败归类：`scope_denied` 走停用视图，其余显示服务端原话。 */
export function classifyMattermostFailure(error: unknown): MattermostFailure {
  if (isScopeDeniedError(error)) return { kind: 'denied' };
  return { kind: 'error', message: mattermostErrorText(error) };
}
