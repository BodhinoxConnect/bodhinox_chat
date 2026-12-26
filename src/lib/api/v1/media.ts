// ============================================================
// Files of the public API (v3.2-e): what an upload may be, storing it once, which file a media_id may name, and the file of
// a message as an answer.
//
// An upload is a media_objects row in chat-media under account-<id>/api/. The object name comes from the key id, the
// Idempotency-Key and the content, so a repeat finds the first upload and another file is told apart. original_name is written
// last: a row without it is an upload still running, or one whose process stopped, which a repeat takes over after
// STALE_MINUTES and the retention sweep removes after a day. deleted_at: DELETE /api/v1/media/{id} took it, and the same two
// finish what storage did not do then. A finished file is never removed by itself.
// Storage and database errors never leave this file as they are: they can name the storage address.
// ============================================================

import { createHash, randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { sniffAudio } from '@/lib/ai/transcribe/audio';
import { TranscribeError } from '@/lib/ai/transcribe/errors';
import { badRequest, ApiError } from '@/lib/api/v1/respond';
import { digest } from '@/lib/api/v1/start-flow';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { lockMediaKey } from '@/lib/billing/limits';
import { getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { API_MEDIA_SUBFOLDER, findMediaReferences, isMediaId, MEDIA_LIBRARY_BUCKET } from '@/lib/inbox/media-library';
import { extensionForMime, mediaFilename, sanitizeFilename } from '@/lib/media/filename';
import { loadMessageMedia } from '@/lib/media/load-message-media';
import { baseMimeType, MEDIA_PROXY_CSP } from '@/lib/media/proxy-response-headers';
import { mediaObjectUrl } from '@/lib/storage/client';
import { storageKey } from '@/lib/storage/policy';
import { deletePrivateObjects, putMedia, storageConfigured } from '@/lib/storage/server';
import { sniffType } from '@/lib/support/file-sniff';
import { MEDIA_HEADER_SPECS } from '@/lib/whatsapp/media-header-types';
import type { ContentType } from '@/types';

const MB = 1024 * 1024;
export const API_MEDIA = {
  /** The multipart body: one file of 16 MB and its headers. */
  bodyBytes: 17 * MB, bodyTimeoutMs: 30_000, imageBytes: 5 * MB, fileBytes: 16 * MB,
  /** Uploads and downloads at once in this process, of one key and of all keys: each holds a file in memory (an upload up to four copies). */
  transfers: 3, allTransfers: 10, downloadMs: 5 * 60_000,
  /** How long storage may take to store or delete one file. Storing must end well before STALE_MINUTES: then a repeat takes over. */
  storeMs: 2 * 60_000, deleteMs: 5_000,
} as const;
const STALE_MINUTES = 10;
/** Unfinished uploads older than this go with the retention sweep, at most `sweepBatch` of a workspace in a run. */
const UNFINISHED_HOURS = 24, SWEEP_BATCH = 200;

// ---- Transfers at once ----

const transfers = new Map<string, number>();

/** Takes one of the key's places, or throws 429. The returned function gives it back; calling it again does nothing. */
export function takeTransfer(keyId: string): () => void {
  const running = transfers.get(keyId) ?? 0;
  const refuse = (message: string) => new ApiError('too_many_transfers', message, 429, { 'Retry-After': '5' });
  if (running >= API_MEDIA.transfers) throw refuse(`At most ${API_MEDIA.transfers} uploads and downloads can run at once`);
  if ([...transfers.values()].reduce((sum, n) => sum + n, 0) >= API_MEDIA.allTransfers) throw refuse('Too many files are moving right now. Try again in a moment.');
  transfers.set(keyId, running + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (transfers.get(keyId) ?? 1) - 1;
    if (left > 0) transfers.set(keyId, left);
    else transfers.delete(keyId);
  };
}

// ---- What an upload may be ----

/** File name ending to type; the first ending of a type is the one a stored name gets. Text files are not accepted: their bytes cannot tell text from a script. */
const BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', weba: 'audio/webm',
};
const TYPES = new Set(Object.values(BY_EXTENSION));
/** Other spellings clients send. */
const ALIASES: Record<string, string> = { 'image/jpg': 'image/jpeg', 'audio/mp3': 'audio/mpeg', 'audio/m4a': 'audio/mp4', 'audio/x-m4a': 'audio/mp4',
  'audio/opus': 'audio/ogg', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav' };

/** The type of the bytes, null when unknown. MP4 and WebM files hold sound or video alike, so `audio` says which one was meant. */
function typeOfBytes(bytes: Uint8Array, audio: boolean): string | null {
  // Named as a PDF, so that text is never accepted.
  const type = sniffType(bytes, 'application/pdf');
  if (type && !(audio && type.startsWith('video/'))) return type;
  const sound = sniffAudio(bytes);
  if (!sound || sound === 'unsupported') return null;
  // HEIC and AVIF pictures come in the same box as an .m4a.
  return sound.kind === 'm4a' && !type && !/^M4[AB] $/.test(String.fromCharCode(...bytes.subarray(8, 12))) ? null : sound.mime;
}

export interface ApiUpload { bytes: Uint8Array; type: string; name: string }

/** Checks one file by its bytes. Throws ApiError. */
export function checkUpload(bytes: Uint8Array, name: string, claimedType: string): ApiUpload {
  if (!bytes.byteLength) throw badRequest("'file' is empty");
  if (bytes.byteLength > API_MEDIA.fileBytes) throw new ApiError('too_large', 'Files can be at most 16 MB, pictures 5 MB', 413);
  const mime = baseMimeType(claimedType);
  const claimed = !mime || mime === 'application/octet-stream' ? BY_EXTENSION[/\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toLowerCase() ?? ''] : ALIASES[mime] ?? mime;
  if (!claimed || !TYPES.has(claimed))
    throw new ApiError('unsupported_type', 'Send a JPEG, PNG, WebP or GIF picture, a PDF, DOCX or XLSX document, or an MP4, WebM, MP3, M4A, AAC, OGG or WAV file', 415);
  if (typeOfBytes(bytes, claimed.startsWith('audio/')) !== claimed)
    throw new ApiError('type_mismatch', 'The content of the file does not match its type', 415);
  if (claimed.startsWith('image/') && bytes.byteLength > API_MEDIA.imageBytes) throw new ApiError('too_large', 'Files can be at most 16 MB, pictures 5 MB', 413);
  // The ending always says what the bytes are: a picture named page.html is stored as page.jpg.
  const ending = Object.keys(BY_EXTENSION).find((e) => BY_EXTENSION[e] === claimed);
  return { bytes, type: claimed, name: cleanName(`${sanitizeFilename(name).replace(/\.[^.]*$/, '') || 'file'}.${ending}`) };
}

/** The one `file` of a multipart body, checked. Throws ApiError. */
export async function parseUpload(body: Uint8Array<ArrayBuffer>, contentType: string | null): Promise<ApiUpload> {
  const form = await new Response(body, { headers: { 'Content-Type': contentType ?? '' } }).formData().catch(() => null);
  const files = form?.getAll('file') ?? [];
  if (files.length !== 1 || !(files[0] instanceof File)) throw badRequest("Send multipart/form-data with one file in the field 'file'");
  return checkUpload(new Uint8Array(await files[0].arrayBuffer()), files[0].name, files[0].type);
}

/** Without line breaks, broken characters and the marks that make a name read backwards. */
const cleanName = (name: string) => sanitizeFilename(name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')).replace(/\p{Cs}/gu, '');

// ---- Storing an upload once ----

export interface ApiMedia { id: string; content_type: string; size: number }
interface StoredRow { id: string; object_key: string; content_type: string; byte_size: bigint; finished: boolean; stale: boolean }

const folder = (accountId: string) => `account-${accountId}/${API_MEDIA_SUBFOLDER}/`;
const owner = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work);
const unavailable = () => new ApiError('unavailable', 'The file could not be read or stored right now. Try again.', 503, { 'Retry-After': '10' });

/** A row nobody can use: its upload stopped before the end, or it was deleted. */
const STALE = Prisma.sql`NOT in_library AND (deleted_at IS NOT NULL
  OR (original_name IS NULL AND created_at < now() - make_interval(mins => ${STALE_MINUTES}::int)))`;

/** The upload stored at `path`, else another file sent with the same Idempotency-Key (`prefix`: the name without the content's part). */
async function findUpload(accountId: string, prefix: string, path: string): Promise<StoredRow | undefined> {
  // The range is for the index: after the prefix only 0-9 and a-f follow.
  const [row] = await owner(accountId, (tx) => tx.$queryRaw<StoredRow[]>`
    SELECT id::text AS id, object_key, content_type, byte_size, original_name IS NOT NULL AND deleted_at IS NULL AS finished, ${STALE} AS stale
    FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET}
      AND object_key >= ${prefix} AND object_key < ${`${prefix}g`} AND starts_with(object_key, ${prefix})
    ORDER BY object_key=${path} DESC, stale, created_at LIMIT 1`);
  return row;
}

/**
 * Clears what an unfinished or deleted upload left, object and row. Not `mine`: only a stale row goes, and the object stays when
 * another call has a row for this name. The lock is the one an upload takes first, so none can start in between. When storage
 * does not delete the object this throws and the row stays, for a later try. True when a row went.
 */
async function discard(accountId: string, path: string, mine: boolean, db = getPrisma()): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await lockMediaKey(tx, accountId, MEDIA_LIBRARY_BUCKET, path);
    const [row] = await tx.$queryRaw<{ stale: boolean }[]>`SELECT ${STALE} AS stale
      FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND object_key=${path}`;
    if (row && !mine && !row.stale) return false;
    await deletePrivateObjects([storageKey(MEDIA_LIBRARY_BUCKET, path, { accountId })], AbortSignal.timeout(API_MEDIA.deleteMs));
    await tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND object_key=${path}`;
    return !!row;
  }, db);
}

/**
 * One workspace's part of the hourly data.retention_sweep: uploads that did not finish within a day, and deleted files whose
 * object storage did not remove then. Only names this file makes, stored without a member; discard looks again under the lock.
 * Returns files removed; a storage error throws and the next run goes on.
 */
export async function sweepUnfinishedUploads(accountId: string): Promise<number> {
  if (!storageConfigured()) return 0;
  const db = getWorkerPrisma();
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ object_key: string }[]>`
    SELECT object_key FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND uploaded_by IS NULL AND NOT in_library
      AND starts_with(object_key, ${folder(accountId)}) AND substr(object_key, ${folder(accountId).length + 1}::int) ~ '^([0-9a-f]{80}|[0-9a-f-]{36})$'
      AND (deleted_at IS NOT NULL OR (original_name IS NULL AND created_at < now() - make_interval(hours => ${UNFINISHED_HOURS}::int)))
    ORDER BY created_at LIMIT ${SWEEP_BATCH}`, db);
  let removed = 0;
  for (const row of rows) if (await discard(accountId, row.object_key, false, db)) removed++;
  return removed;
}

/**
 * Deletes a file uploaded through this API. in_use: something can still show or send it (findMediaReferences), or it is retained.
 * No send finds it and it no longer counts once deleted_at commits; an object storage does not remove now goes with the sweep.
 */
export async function deleteUpload(accountId: string, id: string): Promise<'deleted' | 'not_found' | 'in_use'> {
  if (!isMediaId(id)) return 'not_found';
  const found = await owner(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ object_key: string; retained: boolean }[]>`
      SELECT object_key, COALESCE(retain_until > now(), false) AS retained FROM media_objects
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND starts_with(object_key, ${folder(accountId)})
        AND original_name IS NOT NULL AND deleted_at IS NULL AND NOT in_library FOR UPDATE`;
    if (!row) return 'not_found' as const;
    if (row.retained || (await findMediaReferences(tx, accountId, MEDIA_LIBRARY_BUCKET, row.object_key)).length) return 'in_use' as const;
    await tx.$executeRaw`UPDATE media_objects SET deleted_at=now() WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    return { path: row.object_key };
  }).catch(() => { throw new Error('Media delete failed'); });
  if (typeof found === 'string') return found;
  await discard(accountId, found.path, false).catch(() => undefined);
  return 'deleted';
}

export type StoreResult = { media: ApiMedia } | { refused: 'idempotency_mismatch' | 'upload_in_progress' };

/** Stores an upload in the plan's storage. Throws PlanLimitError when it does not fit, ApiError when storage does not answer. */
export async function storeUpload(args: { accountId: string; keyId: string; idempotencyKey: string | null; file: ApiUpload }): Promise<StoreResult> {
  try {
    return await store(args);
  } catch (error) {
    if (error instanceof PlanLimitError) throw error;
    console.error('[api/v1/media] upload not stored', { error: error instanceof Error ? error.name : 'unknown' });
    throw unavailable();
  }
}

async function store({ accountId, keyId, idempotencyKey, file }: Parameters<typeof storeUpload>[0]): Promise<StoreResult> {
  if (!storageConfigured()) throw new Error('Storage is not configured');
  const prefix = `${folder(accountId)}${idempotencyKey ? digest(`${keyId}:${idempotencyKey}`) : randomUUID()}`;
  const path = idempotencyKey ? prefix + createHash('sha256').update(file.bytes).digest('hex').slice(0, 40) : prefix;
  const answer = (row: StoredRow): StoreResult => {
    if (!row.finished) return { refused: 'upload_in_progress' };
    return row.object_key === path && row.content_type === file.type
      ? { media: { id: row.id, content_type: row.content_type, size: Number(row.byte_size) } } : { refused: 'idempotency_mismatch' };
  };
  if (idempotencyKey) {
    const row = await findUpload(accountId, prefix, path);
    if (row && !row.stale) return answer(row);
    if (row) await discard(accountId, row.object_key, false);
  }
  try {
    await putMedia({ accountId, role: 'owner' }, MEDIA_LIBRARY_BUCKET, path, file.bytes, file.type, false, false, true, AbortSignal.timeout(API_MEDIA.storeMs));
  } catch (error) {
    if (error instanceof PlanLimitError) throw error;
    // Another call with the same key and file came first.
    const row = idempotencyKey ? await findUpload(accountId, prefix, path) : undefined;
    if (row?.object_key === path) return answer(row);
    // The object may be there although storage's answer was lost; left there it would refuse every repeat.
    await discard(accountId, path, !idempotencyKey).catch(() => undefined);
    throw error;
  }
  try {
    const [row] = await owner(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`UPDATE media_objects SET original_name=${file.name}
      WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND object_key=${path} RETURNING id::text AS id`);
    if (!row) throw new Error('The upload is gone');
    return { media: { id: row.id, content_type: file.type, size: file.bytes.byteLength } };
  } catch (error) {
    await discard(accountId, path, true).catch(() => undefined);
    throw error;
  }
}

// ---- Sending with a media id ----

/** What WhatsApp takes for each message type; any file can go as a document. */
const SENDABLE: Record<string, readonly string[]> = { image: MEDIA_HEADER_SPECS.image.mimeTypes, video: MEDIA_HEADER_SPECS.video.mimeTypes,
  audio: ['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/amr', 'audio/ogg'] };
export const canSendAs = (messageType: string, contentType: string): boolean =>
  messageType === 'document' || !!SENDABLE[messageType]?.includes(baseMimeType(contentType) ?? '');

/**
 * The file a media_id names: uploaded through this API or in the media library, of this workspace. Anything else stored here
 * (a customer's file, a member's attachment) is null, like an unknown id.
 */
export async function findSendableMedia(accountId: string, id: string): Promise<{ url: string; type: string; name: string | null } | null> {
  if (!isMediaId(id)) return null;
  const [row] = await owner(accountId, (tx) => tx.$queryRaw<{ object_key: string; content_type: string; original_name: string | null }[]>`
    SELECT object_key, content_type, original_name FROM media_objects
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND deleted_at IS NULL
      AND (in_library OR (starts_with(object_key, ${folder(accountId)}) AND original_name IS NOT NULL))`)
    .catch(() => { throw new Error('Media lookup failed'); });
  return row ? { url: mediaObjectUrl(MEDIA_LIBRARY_BUCKET, row.object_key), type: row.content_type, name: row.original_name } : null;
}

// ---- The file of a message ----

export interface MessageFile { bytes: Uint8Array; type: string; name: string }

/** A message's file. A deleted message, one without a file and one of another workspace all throw the same 404. */
export async function loadMessageFile(accountId: string, messageId: string): Promise<MessageFile> {
  const missing = () => new ApiError('not_found', 'This message has no file', 404);
  if (!isMediaId(messageId)) throw missing();
  const [message] = await owner(accountId, (tx) => tx.$queryRaw<{ media_url: string; media_type: string | null; content_type: string; content_text: string | null; created_at: Date | null }[]>`
    SELECT media_url, media_type, content_type, content_text, created_at FROM messages
    WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND media_url IS NOT NULL
      AND deleted_by_customer_at IS NULL AND deleted_in_phone_app_at IS NULL`)
    .catch(() => { throw new Error('Message lookup failed'); });
  if (!message) throw missing();
  const bytes = await loadMessageMedia(accountId, message.media_url).catch((error: unknown) => {
    const code = error instanceof TranscribeError ? error.code : null;
    if (code === 'too_large') throw new ApiError('too_large', 'The file is larger than 16 MB', 413);
    if (code === 'media_expired') throw new ApiError('media_expired', 'WhatsApp or Instagram no longer has this file', 410);
    if (code === 'media_missing') throw missing();
    console.error('[api/v1/media] file not read', { code: code ?? 'unknown' });
    throw unavailable();
  });
  const declared = baseMimeType(message.media_type);
  const type = declared && extensionForMime(declared) !== 'bin' ? declared : typeOfBytes(bytes, message.content_type === 'audio') ?? 'application/octet-stream';
  // Without media_url: the name of a provider's or our own stored object is not for callers.
  return { bytes, type, name: cleanName(mediaFilename({ content_type: message.content_type as ContentType, content_text: message.content_text ?? undefined,
    media_type: type, created_at: (message.created_at ?? new Date()).toISOString() })) };
}

const PIECE = 64 * 1024;

/**
 * The file as an answer. The bytes stay in memory until the caller has read them, so `release` (takeTransfer) is called when
 * the last piece is taken, the caller hangs up or `downloadMs` is over, whichever is first.
 */
export function fileResponse(request: Request, file: MessageFile, release: () => void): Response {
  const headers = {
    'Content-Type': file.type, 'Content-Length': String(file.bytes.byteLength),
    'Content-Disposition': `attachment; filename="${file.name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': MEDIA_PROXY_CSP, 'Cache-Control': 'private, no-store',
  };
  // Next.js answers HEAD with this handler and never reads the body.
  if (request.method === 'HEAD') {
    release();
    return new Response(null, { headers });
  }
  let bytes = file.bytes, at = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const end = () => {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', stop);
    bytes = new Uint8Array(0);
    release();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = () => { end(); controller.error(new Error('Transfer stopped')); };
      timer = setTimeout(stop, API_MEDIA.downloadMs);
      timer.unref?.();
      if (request.signal.aborted) stop();
      else request.signal.addEventListener('abort', stop, { once: true });
    },
    pull(controller) {
      controller.enqueue(bytes.subarray(at, at + PIECE));
      at += PIECE;
      if (at >= bytes.byteLength) { end(); controller.close(); }
    },
    cancel: () => end(),
  }, { highWaterMark: 0 });
  return new Response(body, { headers });
}
