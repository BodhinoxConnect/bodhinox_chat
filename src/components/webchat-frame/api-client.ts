// v1.2-w4 chat frame: typed calls to the visitor API (v1.2-w2) on the app's own origin. The bearer
// visitor token goes in the Authorization header only when one is stored; cookies are never sent
// (credentials: 'omit'). Every call answers { ok, status, code, retryAfterMs, body } and never throws.

export interface ServerMessage { id: string; from: 'visitor' | 'team'; text: string; at: string }
export interface ApiResult<T> { ok: boolean; status: number; code: string | null; retryAfterMs: number | null; body: T | null }

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.round(seconds * 1000), 120_000);
  return null;
}

export function createApi(widgetKey: string, getToken: () => string | null, fetcher: Fetch = (i, init) => fetch(i, init)) {
  const base = `/api/public/webchat/${encodeURIComponent(widgetKey)}`;

  async function call<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown } = {}): Promise<ApiResult<T>> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const res = await fetcher(`${base}${path}`, {
        method: init.method ?? 'GET', headers, credentials: 'omit', cache: 'no-store',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const body = (await res.json().catch(() => null)) as (T & { code?: unknown }) | null;
      const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : null;
      return { ok: res.ok, status: res.status, code, retryAfterMs: retryAfterMs(res.headers.get('retry-after')), body };
    } catch {
      return { ok: false, status: 0, code: 'network', retryAfterMs: null, body: null };
    }
  }

  return {
    config: () => call<{ away?: boolean }>('/config'),
    session: (body: { page_url: string; referrer: string | null; website: string }) =>
      call<{ visitor_token?: string; has_chat?: boolean }>('/session', { method: 'POST', body }),
    messages: (after: string | null) =>
      call<{ messages?: ServerMessage[] }>(`/messages${after ? `?after=${encodeURIComponent(after)}` : ''}`),
    send: (body: { text: string; client_message_id: string; website: string }) =>
      call<{ id?: string; at?: string; duplicate?: boolean }>('/messages', { method: 'POST', body }),
    read: () => call<{ ok?: boolean }>('/read', { method: 'POST', body: {} }),
  };
}

export type WebchatApi = ReturnType<typeof createApi>;

/** A random v4 UUID: crypto.randomUUID, else getRandomValues. */
export function newClientMessageId(cryptoImpl: Pick<Crypto, 'getRandomValues'> & { randomUUID?: () => string } = crypto): string {
  if (typeof cryptoImpl.randomUUID === 'function') return cryptoImpl.randomUUID();
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Only well-formed rows of a GET messages body. */
export function parseServerMessages(body: unknown): ServerMessage[] {
  const rows = body && typeof body === 'object' ? (body as { messages?: unknown }).messages : null;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is ServerMessage => !!row && typeof row === 'object'
    && typeof row.id === 'string' && (row.from === 'visitor' || row.from === 'team')
    && typeof row.text === 'string' && typeof row.at === 'string');
}
