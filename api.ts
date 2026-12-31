/**
 * Mattermost REST v4 helpers. Every error string is passed through `redactSecret` so the
 * Bot access token can never leak into logs, HTTP responses or delivery errors.
 */

export interface MmResult<T = unknown> {
  ok: boolean;
  status?: number;
  data?: T;
  error?: string;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function redactSecret(text: string, secret?: string): string {
  const token = typeof secret === 'string' ? secret : '';
  if (!token) return text;
  let out = text.split(token).join('***');
  const encoded = encodeURIComponent(token);
  if (encoded !== token) out = out.split(encoded).join('***');
  return out;
}

export async function mmRequest<T>(input: {
  serverUrl: string;
  token: string;
  method: string;
  path: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<MmResult<T>> {
  const base = input.serverUrl.replace(/\/+$/, '');
  const url = `${base}/api/v4${input.path}`;
  const timeoutMs = input.timeoutMs ?? 15000;
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.token}`,
      Accept: 'application/json',
    };
    let body: string | undefined;
    if (input.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(input.body);
    }
    const res = await fetch(url, {
      method: input.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let data: unknown;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = undefined;
      }
    }
    if (!res.ok) {
      const message =
        data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string'
          ? (data as { message: string }).message
          : raw.slice(0, 200) || res.statusText;
      return {
        ok: false,
        status: res.status,
        error: redactSecret(`HTTP ${res.status}: ${message}`, input.token),
      };
    }
    return { ok: true, status: res.status, data: data as T };
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : '';
    const message = name === 'TimeoutError' || name === 'AbortError' ? `请求超时（${timeoutMs}ms）` : errorText(error);
    return { ok: false, error: redactSecret(message, input.token) };
  }
}

export interface MmUser {
  id?: string;
  username?: string;
}

export function getMe(serverUrl: string, token: string): Promise<MmResult<MmUser>> {
  return mmRequest<MmUser>({ serverUrl, token, method: 'GET', path: '/users/me' });
}

export function getUser(serverUrl: string, token: string, userId: string): Promise<MmResult<MmUser>> {
  return mmRequest<MmUser>({ serverUrl, token, method: 'GET', path: `/users/${encodeURIComponent(userId)}` });
}

export function createPost(
  serverUrl: string,
  token: string,
  body: { channel_id: string; message: string; root_id?: string },
): Promise<MmResult<{ id?: string }>> {
  return mmRequest<{ id?: string }>({ serverUrl, token, method: 'POST', path: '/posts', body });
}

export interface MmChannelPostsResponse {
  order?: string[];
  posts?: Record<string, unknown>;
}

export function getChannelPosts(
  serverUrl: string,
  token: string,
  channelId: string,
  sinceMs: number,
): Promise<MmResult<MmChannelPostsResponse>> {
  const query = new URLSearchParams({ per_page: '200' });
  if (sinceMs > 0) query.set('since', String(Math.floor(sinceMs)));
  return mmRequest<MmChannelPostsResponse>({
    serverUrl,
    token,
    method: 'GET',
    path: `/channels/${encodeURIComponent(channelId)}/posts?${query.toString()}`,
  });
}

/** Retry network errors, 429 and 5xx up to 3 times (4 total attempts); never retry other 4xx (bad token, bad channel…). */
export async function mmWithRetry<T>(
  fn: () => Promise<MmResult<T>>,
  opts: { attempts?: number; baseDelayMs?: number } = {},
): Promise<{ result: MmResult<T>; attempts: number }> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const baseDelay = Math.max(0, opts.baseDelayMs ?? 500);
  let last: MmResult<T> = { ok: false, error: 'not attempted' };
  for (let i = 1; i <= attempts; i += 1) {
    last = await fn();
    if (last.ok) return { result: last, attempts: i };
    const retryable = last.status === undefined || last.status === 429 || last.status >= 500;
    if (!retryable || i === attempts) return { result: last, attempts: i };
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, baseDelay * 2 ** (i - 1));
      timer.unref?.();
    });
  }
  return { result: last, attempts };
}
