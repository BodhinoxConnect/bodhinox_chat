/**
 * One safe read from Plivo's API, shared by the call records reader (plivo-records.ts) and the number checks (plivo.ts). Server only,
 * worker only: a constant host, our own main credentials, no redirect, 10 seconds and a size cap. On an error nothing but a word
 * leaves this file: the address holds the account id, and a reply can hold numbers and names. It logs nothing.
 */
import { isStaging } from '@/lib/runtime/app-env';
import type { ProviderCheckError } from '@/lib/voice/provider-check';

export const PLIVO_API_ORIGIN = 'https://api.plivo.com';
const REQUEST_TIMEOUT_MS = 10_000;
const BODY_CAP_BYTES = 256 * 1024;

export interface PlivoCredentials { authId: string; authToken: string }

/** Both names set, or null: no credentials means nothing is read. Always null on staging (APP_ENV): Plivo has no test keys. */
export function plivoCredentials(env: Record<string, string | undefined> = process.env): PlivoCredentials | null {
  if (isStaging(env)) return null;
  const authId = env.PLIVO_AUTH_ID?.trim(), authToken = env.PLIVO_AUTH_TOKEN?.trim();
  return authId && authToken ? { authId, authToken } : null;
}

/** The body as text, or null when it is larger than the cap. */
async function boundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > BODY_CAP_BYTES) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The reply as an object, or null for anything else. */
function jsonObject(body: string | null): Record<string, unknown> | null {
  try {
    const reply: unknown = body === null ? null : JSON.parse(body);
    return reply && typeof reply === 'object' && !Array.isArray(reply) ? reply as Record<string, unknown> : null;
  } catch { return null; }
}

/** `notFound`: a 404 with a JSON object, so from the API itself and not from something in between. */
export type PlivoReply = { ok: true; reply: Record<string, unknown> } | { ok: false; error: ProviderCheckError; notFound: boolean };

/** GET /v1/Account/{auth_id}/{path}. The caller checks the form of every part of `path`. Never throws. */
export async function plivoGet(credentials: PlivoCredentials, path: string, fetcher: typeof fetch = fetch): Promise<PlivoReply> {
  const failed = (error: ProviderCheckError, notFound = false): PlivoReply => ({ ok: false, error, notFound });
  // The id becomes a part of the path, so its form is checked first: the request can only go where it is meant to.
  if (!/^[A-Za-z0-9]{8,40}$/.test(credentials.authId)) return failed('sign_in_failed');
  let status: number, body: string | null;
  try {
    const response = await fetcher(`${PLIVO_API_ORIGIN}/v1/Account/${credentials.authId}/${path}`, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { accept: 'application/json', authorization: `Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString('base64')}` },
    });
    status = response.status;
    const read = status === 200 || status === 404;
    if (!read) await response.body?.cancel().catch(() => undefined);
    body = read ? await boundedText(response) : '';
  } catch {
    // A refused connection, a timeout, a redirect. The error text can hold the address, so it is dropped.
    return failed('unavailable');
  }
  if (status === 401 || status === 403) return failed('sign_in_failed');
  if (status === 429) return failed('too_many');
  const reply = jsonObject(body);
  if (status !== 200) return failed('unavailable', status === 404 && reply !== null);
  return reply ? { ok: true, reply } : failed('bad_reply');
}
