// Reads one message's file (transcription and the public API): our private storage, Meta's media endpoint with the workspace's own token, or Instagram's CDN.
// media_url comes from a webhook, so nothing is fetched outside those three: redirects are followed by hand with the same
// check, the token goes only to the first host, and both the size and the time are capped. No URL is ever logged.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { authorizeObject, storageKey } from '@/lib/storage/policy';
import { getPrivateObject, isMissingObject, storageConfigured } from '@/lib/storage/server';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getMediaUrl, MetaApiError } from '@/lib/whatsapp/meta-api';
import { orderNumbers } from '@/lib/whatsapp/sender-config';
import { MAX_AUDIO_BYTES } from '@/lib/ai/transcribe/audio';
import { TranscribeError } from '@/lib/ai/transcribe/errors';

const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 2;
const META_HOSTS = ['fbsbx.com', 'fbcdn.net', 'cdninstagram.com', 'facebook.com', 'whatsapp.net'];

/** The URL when it is plain https on one of Meta's hosts; otherwise null. */
export function metaMediaUrl(raw: string, base?: string): URL | null {
  let url: URL;
  try { url = new URL(raw, base); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const ok = url.protocol === 'https:' && !url.port && !url.username && !url.password
    && META_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  return ok ? url : null;
}

/** Reads a body, stopping as soon as it passes the size limit or `signal` aborts. */
export async function readCapped(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_AUDIO_BYTES) {
      await reader.cancel().catch(() => {});
      throw new TranscribeError('too_large');
    }
    chunks.push(value);
  }
  // A cancelled reader ends like a finished one: never half a file.
  if (signal?.aborted) throw new TranscribeError('timeout');
  return new Uint8Array(Buffer.concat(chunks));
}

async function fetchMeta(raw: string, token: string | null, signal: AbortSignal): Promise<Uint8Array> {
  let url = metaMediaUrl(raw);
  const firstHost = url?.host;
  for (let hop = 0; url && hop <= MAX_REDIRECTS; hop++) {
    const res: Response = await fetch(url, {
      redirect: 'manual', signal, headers: token && url.host === firstHost ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      url = location ? metaMediaUrl(location, url.href) : null;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      // The CDN answers 403 once a signed link has run out.
      throw new TranscribeError([403, 404, 410].includes(res.status) ? 'media_expired'
        : res.status === 429 || res.status >= 500 ? 'unavailable' : 'media_missing');
    }
    if (Number(res.headers.get('content-length')) > MAX_AUDIO_BYTES) {
      await res.body.cancel().catch(() => {});
      throw new TranscribeError('too_large');
    }
    return readCapped(res.body);
  }
  throw new TranscribeError('media_missing');
}

async function fromStorage(accountId: string, query: string, signal: AbortSignal): Promise<Uint8Array> {
  const params = new URLSearchParams(query);
  const bucket = params.get('bucket') ?? '';
  const key = params.get('key') ?? '';
  try {
    if (bucket !== 'chat-media') throw new Error('Not chat media');
    authorizeObject(bucket, key, { accountId }, 'read');
  } catch {
    throw new TranscribeError('media_missing');
  }
  if (!storageConfigured()) throw new TranscribeError('media_missing');
  const object = await getPrivateObject(storageKey(bucket, key, { accountId }), signal).catch((error) => {
    throw new TranscribeError(isMissingObject(error) ? 'media_missing' : 'unavailable');
  });
  if ((object.size ?? 0) > MAX_AUDIO_BYTES) {
    await object.body.cancel().catch(() => {});
    throw new TranscribeError('too_large');
  }
  return readCapped(object.body, signal);
}

/** Meta no longer has this media id (404, or its "does not exist" answer). */
const isGone = (error: unknown) => error instanceof MetaApiError
  && (error.httpStatus === 404 || (error.code === 100 && error.subcode === 33));
/** A refusal that stays the same; anything else (network, 429, 5xx) is worth a retry. */
const isFinal = (error: unknown) => error instanceof MetaApiError && error.httpStatus !== 429 && error.httpStatus < 500;

/** Meta hands a media id only to the WABA it arrived on, so each distinct token is tried, default number first (as the media route does). */
async function fromMeta(accountId: string, mediaId: string, signal: AbortSignal): Promise<Uint8Array> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string; is_default: boolean | null; created_at: Date | null; access_token: string }[]>`
    SELECT id::text AS id, is_default, created_at, access_token FROM whatsapp_config
    WHERE account_id=${accountId}::uuid AND access_token IS NOT NULL AND access_token <> ''`, getWorkerPrisma());
  const errors: unknown[] = [];
  for (const token of new Set(orderNumbers(rows).map((row) => decrypt(row.access_token)))) {
    let url: string;
    try {
      url = (await getMediaUrl({ mediaId, accessToken: token, signal })).url;
    } catch (error) {
      errors.push(error);
      continue;
    }
    return fetchMeta(url, token, signal);
  }
  throw new TranscribeError(errors.some((e) => !isFinal(e)) ? 'unavailable' : errors.some(isGone) ? 'media_expired' : 'media_missing');
}

/** The file behind a stored media_url: at most 16 MiB, within 30 seconds. Throws TranscribeError. */
export async function loadMessageMedia(accountId: string, mediaUrl: string): Promise<Uint8Array> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new TranscribeError('timeout')); }, FETCH_TIMEOUT_MS);
  });
  const read = () => {
    if (mediaUrl.startsWith('/api/media/object?')) return fromStorage(accountId, mediaUrl.slice(mediaUrl.indexOf('?') + 1), controller.signal);
    const mediaId = /^\/api\/whatsapp\/media\/(\d{1,64})$/.exec(mediaUrl)?.[1];
    return mediaId ? fromMeta(accountId, mediaId, controller.signal) : fetchMeta(mediaUrl, null, controller.signal);
  };
  try {
    return await Promise.race([read(), late]);
  } catch (error) {
    throw error instanceof TranscribeError ? error : new TranscribeError('unavailable');
  } finally {
    clearTimeout(timer);
  }
}
