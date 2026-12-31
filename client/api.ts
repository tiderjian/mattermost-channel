import { api } from 'pi-bot/client';
import type { MattermostSettings, MattermostState, MattermostStateResponse } from './types';

export interface MattermostRequestOptions {
  signal?: AbortSignal;
}

export interface MattermostApiRequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

/** 宿主 `api` helper 的形状（`pi-bot/client` 的 `api` 与 `ctx.api` 都满足）。 */
export type MattermostApiFn = <T>(
  endpoint: string,
  options?: MattermostApiRequestOptions,
) => Promise<T>;

export interface MattermostApiClient {
  getState(botId: string, options?: MattermostRequestOptions): Promise<MattermostState>;
  /** `PUT /api/p/mattermost-channel/bots/:botId/settings`，body 始终是完整 settings（6 字段）。 */
  saveSettings(
    botId: string,
    settings: MattermostSettings,
    options?: MattermostRequestOptions,
  ): Promise<MattermostState>;
  pair(botId: string, token: string, options?: MattermostRequestOptions): Promise<MattermostState>;
  unpair(botId: string, options?: MattermostRequestOptions): Promise<MattermostState>;
  reconnect(botId: string, options?: MattermostRequestOptions): Promise<MattermostState>;
}

function botsBasePath(botId: string): string {
  return `/api/p/mattermost-channel/bots/${encodeURIComponent(botId)}`;
}

function readState(body: MattermostStateResponse | null | undefined): MattermostState {
  if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object') {
    throw new Error('Mattermost 接口返回缺少 state');
  }
  return body.state;
}

export function createMattermostApiClient(apiFn: MattermostApiFn = api): MattermostApiClient {
  return {
    async getState(botId, options) {
      const body = await apiFn<MattermostStateResponse>(botsBasePath(botId), {
        signal: options?.signal,
      });
      return readState(body);
    },
    async saveSettings(botId, settings, options) {
      const body = await apiFn<MattermostStateResponse>(`${botsBasePath(botId)}/settings`, {
        method: 'PUT',
        body: settings,
        signal: options?.signal,
      });
      return readState(body);
    },
    async pair(botId, token, options) {
      const body = await apiFn<MattermostStateResponse>(`${botsBasePath(botId)}/pair`, {
        method: 'POST',
        body: { token },
        signal: options?.signal,
      });
      return readState(body);
    },
    async unpair(botId, options) {
      const body = await apiFn<MattermostStateResponse>(`${botsBasePath(botId)}/unpair`, {
        method: 'POST',
        body: {},
        signal: options?.signal,
      });
      return readState(body);
    },
    async reconnect(botId, options) {
      const body = await apiFn<MattermostStateResponse>(`${botsBasePath(botId)}/reconnect`, {
        method: 'POST',
        body: {},
        signal: options?.signal,
      });
      return readState(body);
    },
  };
}
