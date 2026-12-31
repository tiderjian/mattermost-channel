/**
 * Mattermost 渠道 client 侧契约类型。
 *
 * 对应后端路由 `GET/PUT/POST /api/p/mattermost-channel/bots/:botId*`；`state` 永远不含 Token
 * （Token 只存在服务端 `ctx.secrets` 里）。
 */

export type MattermostBindingStatus =
  | 'unconfigured'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'auth_failed'
  | 'error'
  | 'stopped';

/**
 * 每 Bot 可编辑设置（`GET state.settings` / `PUT /bots/:botId/settings` 的字段）。
 * 字段名与后端一致：`allowChannelIds` / `allowedUserIds` 是**原始文本**（逗号/空格分隔，'' = 不限），
 * `catchUpOnReconnect` 对应旧字段 `catchUp`。
 */
export interface MattermostSettings {
  serverUrl: string;
  replyInThread: boolean;
  allowChannelIds: string;
  allowedUserIds: string;
  catchUpOnReconnect: boolean;
  maxMessageChars: number;
}

export interface MattermostState {
  botId: string;
  paired: boolean;
  serverUrl: string;
  botUsername: string | null;
  botUserId: string | null;
  status: MattermostBindingStatus;
  lastError: string | null;
  replyInThread: boolean;
  allowChannelIds: string[];
  allowedUserIds: string[];
  catchUp: boolean;
  maxMessageChars: number;
  /** 新后端返回的设置块；旧响应可能没有，读取方必须经 `resolveMattermostSettings` 兜底。 */
  settings?: MattermostSettings;
}

/** 成功响应体：`{ ok: true, state }`。 */
export interface MattermostStateResponse {
  ok?: boolean;
  state: MattermostState;
}
