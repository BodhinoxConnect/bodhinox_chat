// v1.2-w4 chat frame: typed calls to the visitor API (v1.2-w2) on the app's own origin. The bearer
// visitor token goes in the Authorization header only when one is stored; cookies are never sent
// (credentials: 'omit'). Every call answers { ok, status, code, retryAfterMs, body } and never throws.
import { fileNameHeader, parseFile } from './file-link';

/** `file`: a photo or PDF with its signed link (v1.2-w5). */
export interface ServerMessage { id: string; from: 'visitor' | 'team'; text: string; at: string; file?: { url: string; name: string; mime: string };
  /** v1.5-i: suggested replies on an AI answer. */
  chips?: string[];
  /** v1.5-j: the AI wrote this reply (kept only when exactly true). */
  ai?: true }

/** At most 4 non-empty strings of at most 40 characters, else none. */
function parseChips(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.length >= 1 && raw.length <= 4
    && raw.every((c) => typeof c === 'string' && c.length >= 1 && [...c].length <= 40) ? [...raw] as string[] : null;
}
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

  async function call<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown; file?: File } = {}): Promise<ApiResult<T>> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.file) {
      headers['Content-Type'] = 'application/octet-stream';
      const name = fileNameHeader(init.file.name);
      if (name) headers['X-File-Name'] = name;
    }
    try {
      const res = await fetcher(`${base}${path}`, {
        method: init.method ?? 'GET', headers, credentials: 'omit', cache: 'no-store',
        body: init.file ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      });
      const body = (await res.json().catch(() => null)) as (T & { code?: unknown }) | null;
      const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : null;
      return { ok: res.ok, status: res.status, code, retryAfterMs: retryAfterMs(res.headers.get('retry-after')), body };
    } catch {
      return { ok: false, status: 0, code: 'network', retryAfterMs: null, body: null };
    }
  }

  return {
    config: () => call<{ away?: boolean; uploads?: { enabled?: boolean } }>('/config'),
    session: (body: { page_url: string; referrer: string | null; website: string }) =>
      // v1.5-j: page_agent is read only through parsePageAgent (agent-rules.ts).
      call<{ visitor_token?: string; has_chat?: boolean; page_agent?: unknown }>('/session', { method: 'POST', body: { ...body, ...deviceTimeZone() } }),
    messages: (after: string | null) =>
      call<{ messages?: ServerMessage[] }>(`/messages${after ? `?after=${encodeURIComponent(after)}` : ''}`),
    send: (body: { text: string; client_message_id: string; website: string }) =>
      call<{ id?: string; at?: string; duplicate?: boolean }>('/messages', { method: 'POST', body }),
    /** v1.2-w5: the pre-chat form. */
    details: (body: Record<string, unknown>) => call<{ ok?: boolean }>('/details', { method: 'POST', body }),
    /** The raw file is the body; the server takes its type from its bytes. */
    upload: (file: File, clientMessageId: string) =>
      call<{ id?: string; at?: string; duplicate?: boolean }>(`/uploads?client_message_id=${encodeURIComponent(clientMessageId)}`, { method: 'POST', file }),
    read: () => call<{ ok?: boolean }>('/read', { method: 'POST', body: {} }),
  };
}

/** left-c: the device's time zone, for the report's country; nothing when the browser gives none. */
function deviceTimeZone(): { time_zone?: string } {
  try {
    return { time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  } catch {
    return {};
  }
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

/** Only well-formed rows of a GET messages body; a malformed file is dropped and its row stays as text. */
export function parseServerMessages(body: unknown): ServerMessage[] {
  const rows = body && typeof body === 'object' ? (body as { messages?: unknown }).messages : null;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is ServerMessage => !!row && typeof row === 'object'
    && typeof row.id === 'string' && (row.from === 'visitor' || row.from === 'team')
    && typeof row.text === 'string' && typeof row.at === 'string')
    .map((row) => {
      const { file: raw, chips: rawChips, ai, ...rest } = row;
      const file = parseFile(raw);
      const chips = parseChips(rawChips);
      return { ...rest, ...(file ? { file } : {}), ...(chips ? { chips } : {}), ...(ai === true ? { ai: true as const } : {}) };
    });
}
