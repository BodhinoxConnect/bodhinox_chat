// v3.3-d: the files of Instagram posts (bucket instagram-posts, table instagram_scheduled_post_media). Server only.
//
// Upload: the plan's room is reserved from the declared size first (media_objects, as for the chat library), then the bytes are
// stored, then the file gets its row. Every failure removes the object and gives the room back; what a killed process leaves
// behind has no row and goes with sweepPostMedia. Pictures are read whole (16 MB at most) and re-encoded to JPEG, which also
// removes the location and other data in them. Videos are streamed in parts and never held whole; their type comes from their
// first bytes. Meta downloads a file through postMediaUrl: a signed link that is never logged, stored or sent to a browser.
import { randomUUID } from 'node:crypto';
import { hasMinRole } from '@/lib/auth/roles';
import { requireStorageRoom, reserveStorage } from '@/lib/billing/limits';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { INSTAGRAM_POSTS_BUCKET, instagramPostObjectPath, instagramPostStorageKey, storageKey } from '@/lib/storage/policy';
import { deletePrivateObjects, getPrivateObject, isMissingObject, privateObjectSink, privateObjectUrl, putPrivateObject } from '@/lib/storage/server';
import type { InstagramActor } from './connection';
import { workspacePublishBlock, type PublishBlock } from './publish-access';

export const POST_MEDIA_LIMITS = {
  /** Reels and stories (the owner's choice; Meta allows 300 MB for a reel and 100 MB for a story). */
  videoBytes: 100_000_000,
  /** A picture as it is uploaded. */
  pictureUploadBytes: 16 * 1024 * 1024,
  /** Meta: a JPEG of at most 8 MB, 320 to 1440 wide, for feed pictures between 4:5 and 1.91:1. */
  pictureBytes: 8_000_000,
  minWidth: 320,
  maxWidth: 1440,
  minShape: 4 / 5,
  maxShape: 1.91,
  /** An upload nobody used, and the files of a finished post. */
  unusedHours: 24,
  finishedDays: 30,
  /** How long Meta may use a link. */
  linkSeconds: 3600,
} as const;
const MAX_PIXELS = 40_000_000;
/** An upload that sends nothing for this long ends. */
const IDLE_MS = 30_000;
const SWEEP_BATCH = 500;

export type PostMediaErrorCode =
  | 'forbidden' | 'unsupported_type' | 'type_mismatch' | 'too_large' | 'size_mismatch' | 'too_small' | 'unreadable' | 'stalled' | 'not_found'
  | PublishBlock;
const STATUS: Partial<Record<PostMediaErrorCode, number>> = {
  forbidden: 403, unsupported_type: 415, type_mismatch: 415, too_large: 413, stalled: 408, not_found: 404, publishing_off: 503, workspace_blocked: 402,
};
/** An expected upload failure with a fixed code. A plan without room throws PlanLimitError, as everywhere. */
export class PostMediaError extends Error {
  readonly status: number;
  constructor(readonly code: PostMediaErrorCode) {
    super(`Post file: ${code}`);
    this.name = 'PostMediaError';
    this.status = STATUS[code] ?? 400;
  }
}

/** What the browser may know about an uploaded file: no key and no link. */
export interface PostMediaView {
  id: string;
  mediaKind: 'picture' | 'video';
  contentType: string;
  byteSize: number;
  /** Known for pictures only. */
  width: number | null;
  height: number | null;
}

export interface PostUpload {
  /** The Content-Type header: only says picture or video, the bytes decide the rest. */
  contentType: string;
  /** The Content-Length header; the body must have exactly this many bytes. */
  declaredBytes: number;
  body: ReadableStream<Uint8Array>;
}

const PICTURES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VIDEOS = new Set(['video/mp4', 'video/quicktime']);
const MP4_BRANDS = /^(isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|hvc1)$/;

/** The video type the first 12 bytes show (an MP4 or MOV file starts with its ftyp box), or null. */
export function sniffVideo(head: Uint8Array): 'video/mp4' | 'video/quicktime' | null {
  if (head.byteLength < 12) return null;
  const text = Buffer.from(head.subarray(4, 12)).toString('latin1');
  if (!text.startsWith('ftyp')) return null;
  const brand = text.slice(4);
  return brand === 'qt  ' ? 'video/quicktime' : MP4_BRANDS.test(brand) ? 'video/mp4' : null;
}

/** Whether a picture has a shape Instagram takes in the feed (single pictures and carousels, not stories). */
export function feedShapeFits(width: number, height: number): boolean {
  // One pixel of rounding is no reason to refuse a 4:5 picture.
  return (width + 1) / height >= POST_MEDIA_LIMITS.minShape && (width - 1) / height <= POST_MEDIA_LIMITS.maxShape;
}

/** Any picture we take, as an upright sRGB JPEG Instagram takes, without EXIF, location or other data. */
export async function encodePostPicture(input: Uint8Array): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const sharp = (await import('sharp')).default;
  const open = () => sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
  let format: string | undefined;
  try {
    format = (await open().metadata()).format;
  } catch {
    throw new PostMediaError('unreadable');
  }
  if (!format || !PICTURES.has(`image/${format}`)) throw new PostMediaError('type_mismatch');
  for (const quality of [90, 80, 65]) {
    const { data, info } = await open().rotate().flatten({ background: '#ffffff' })
      .resize({ width: POST_MEDIA_LIMITS.maxWidth, withoutEnlargement: true }).toColorspace('srgb')
      .jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true })
      .catch(() => { throw new PostMediaError('unreadable'); });
    if (info.width < POST_MEDIA_LIMITS.minWidth) throw new PostMediaError('too_small');
    if (data.byteLength <= POST_MEDIA_LIMITS.pictureBytes) return { bytes: new Uint8Array(data), width: info.width, height: info.height };
  }
  throw new PostMediaError('too_large');
}

/**
 * The body piece by piece, never more than declared; a body that stops early, sends too much or stalls throws. What is left of
 * the body then is its owner's: the route reads it to the end, a copy from the library cancels it.
 */
async function* exactly(body: ReadableStream<Uint8Array>, declared: number): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PostMediaError('stalled')), IDLE_MS); });
      const next = await Promise.race([reader.read(), idle]).finally(() => clearTimeout(timer));
      if (next.done) break;
      total += next.value.byteLength;
      if (total > declared) throw new PostMediaError('size_mismatch');
      yield next.value;
    }
    if (total !== declared) throw new PostMediaError('size_mismatch');
  } finally {
    reader.releaseLock();
  }
}

interface Stored { bytes: number; contentType: string; width: number | null; height: number | null }

async function storePicture(key: string, input: PostUpload): Promise<Stored> {
  const whole = Buffer.allocUnsafe(input.declaredBytes);
  let at = 0;
  for await (const chunk of exactly(input.body, input.declaredBytes)) { whole.set(chunk, at); at += chunk.byteLength; }
  const picture = await encodePostPicture(whole);
  await putPrivateObject(key, picture.bytes, 'image/jpeg');
  return { bytes: picture.bytes.byteLength, contentType: 'image/jpeg', width: picture.width, height: picture.height };
}

async function storeVideo(key: string, input: PostUpload): Promise<Stored> {
  let head = Buffer.alloc(0);
  let sink: ReturnType<typeof privateObjectSink> | null = null;
  let contentType: ReturnType<typeof sniffVideo> = null;
  try {
    for await (const chunk of exactly(input.body, input.declaredBytes)) {
      if (sink) { await sink.write(chunk); continue; }
      // Nothing is stored before the first bytes say it is a video.
      head = Buffer.concat([head, chunk]);
      if (head.byteLength < 12) continue;
      contentType = sniffVideo(head);
      if (!contentType) throw new PostMediaError('type_mismatch');
      sink = privateObjectSink(key, contentType);
      await sink.write(head);
    }
    if (!sink || !contentType) throw new PostMediaError('type_mismatch');
    return { bytes: await sink.finish(), contentType, width: null, height: null };
  } catch (error) {
    await sink?.abort();
    throw error;
  }
}

const worker = <T>(accountId: string, run: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId }, run, getWorkerPrisma());

/**
 * Undoes a failed upload: its row (a commit whose answer was lost), the object, then the room. The room is given back only once
 * the object is gone; a step that fails is left to sweepPostMedia. The id is new, so nothing else can hold it.
 */
async function discard(accountId: string, id: string): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM instagram_scheduled_post_media WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND post_id IS NULL`);
  await deletePrivateObjects([instagramPostStorageKey(accountId, id)]);
  await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${INSTAGRAM_POSTS_BUCKET} AND object_key=${instagramPostObjectPath(accountId, id)}`);
}

/** Admin: stores one uploaded file for a post that is still to be made. */
export async function storePostMedia(actor: InstagramActor, input: PostUpload): Promise<PostMediaView> {
  if (!hasMinRole(actor.role, 'admin')) throw new PostMediaError('forbidden');
  const type = input.contentType.split(';')[0].trim().toLowerCase();
  const mediaKind = PICTURES.has(type) ? 'picture' : VIDEOS.has(type) ? 'video' : null;
  if (!mediaKind) throw new PostMediaError('unsupported_type');
  const declared = input.declaredBytes;
  if (!Number.isSafeInteger(declared) || declared <= 0) throw new PostMediaError('size_mismatch');
  if (declared > (mediaKind === 'picture' ? POST_MEDIA_LIMITS.pictureUploadBytes : POST_MEDIA_LIMITS.videoBytes)) throw new PostMediaError('too_large');

  const { accountId, userId } = actor;
  const id = randomUUID();
  const path = instagramPostObjectPath(accountId, id);
  const key = instagramPostStorageKey(accountId, id);
  const reservation = await withTenant(actor, async (tx) => {
    const block = await workspacePublishBlock(tx, accountId);
    if (block) throw new PostMediaError(block);
    return reserveStorage(tx, { accountId, uploadedBy: userId, bucket: INSTAGRAM_POSTS_BUCKET, objectKey: path, contentType: type, bytes: declared, upsert: false, enforce: true });
  });
  try {
    const stored = await (mediaKind === 'picture' ? storePicture(key, input) : storeVideo(key, input));
    await withTenant(actor, async (tx) => {
      // A re-encoded picture has another size than the one reserved.
      await requireStorageRoom(tx, accountId, stored.bytes - declared);
      await tx.$executeRaw`UPDATE media_objects SET byte_size=${stored.bytes}, content_type=${stored.contentType}
        WHERE account_id=${accountId}::uuid AND id=${reservation.id}::uuid`;
      await tx.$executeRaw`INSERT INTO instagram_scheduled_post_media(id, account_id, uploaded_by, media_kind, object_key, content_type, byte_size, width, height)
        VALUES(${id}::uuid, ${accountId}::uuid, ${userId}::uuid, ${mediaKind}, ${path}, ${stored.contentType}, ${stored.bytes}, ${stored.width}, ${stored.height})`;
    });
    return { id, mediaKind, contentType: stored.contentType, byteSize: stored.bytes, width: stored.width, height: stored.height };
  } catch (error) {
    await discard(accountId, id).catch(() => undefined);
    throw error;
  }
}

/** Admin: a copy of a file of the chat library, so deleting it there later does not touch the post. */
export async function copyLibraryFileToPost(actor: InstagramActor, libraryMediaId: string): Promise<PostMediaView> {
  if (!hasMinRole(actor.role, 'admin')) throw new PostMediaError('forbidden');
  const [file] = await withTenant(actor, (tx) => tx.$queryRaw<{ object_key: string; content_type: string }[]>`
    SELECT object_key, content_type FROM media_objects
    WHERE account_id=${actor.accountId}::uuid AND id=${libraryMediaId}::uuid AND bucket='chat-media' AND in_library AND deleted_at IS NULL`);
  if (!file) throw new PostMediaError('not_found');
  const source = await getPrivateObject(storageKey('chat-media', file.object_key, actor)).catch((error: unknown) => {
    throw isMissingObject(error) ? new PostMediaError('not_found') : error;
  });
  try {
    return await storePostMedia(actor, { contentType: file.content_type, declaredBytes: source.size ?? 0, body: source.body });
  } finally {
    // Refused before it was read whole: let the storage connection go.
    void source.body.cancel().catch(() => undefined);
  }
}

/** The link Meta downloads a file with. Secret for as long as it lives: never log, store or send it to a browser. */
export function postMediaUrl(accountId: string, mediaId: string): Promise<string> {
  return privateObjectUrl(instagramPostStorageKey(accountId, mediaId), POST_MEDIA_LIMITS.linkSeconds);
}

/**
 * Hourly, per workspace (data.retention_sweep): rows of uploads no post used within a day and of posts finished 30 days ago go
 * first, so nothing can use them any more; then every file without a row, whatever left it behind. A file whose delete fails
 * keeps its media_objects row and is tried again next hour. Returns the files deleted.
 */
export async function sweepPostMedia(accountId: string): Promise<number> {
  await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM instagram_scheduled_post_media WHERE account_id=${accountId}::uuid AND id IN (
    SELECT m.id FROM instagram_scheduled_post_media m
      LEFT JOIN instagram_scheduled_posts p ON p.account_id=m.account_id AND p.id=m.post_id
    WHERE m.account_id=${accountId}::uuid
      AND ((m.post_id IS NULL AND m.created_at < now() - make_interval(hours => ${POST_MEDIA_LIMITS.unusedHours}::int))
        OR (p.status IN ('published','failed','cancelled') AND p.updated_at < now() - make_interval(days => ${POST_MEDIA_LIMITS.finishedDays}::int)))
    LIMIT ${SWEEP_BATCH} FOR UPDATE OF m SKIP LOCKED)`);
  // An upload running now has no row yet, but is far younger than this.
  const orphans = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; file: string }[]>`
    SELECT o.id::text AS id, split_part(o.object_key, '/', 3) AS file FROM media_objects o
    WHERE o.account_id=${accountId}::uuid AND o.bucket=${INSTAGRAM_POSTS_BUCKET} AND o.created_at < now() - make_interval(hours => ${POST_MEDIA_LIMITS.unusedHours}::int)
      AND NOT EXISTS (SELECT 1 FROM instagram_scheduled_post_media m WHERE m.account_id=o.account_id AND m.object_key=o.object_key)
    ORDER BY o.created_at LIMIT ${SWEEP_BATCH}`);
  if (!orphans.length) return 0;
  await deletePrivateObjects(orphans.map((o) => instagramPostStorageKey(accountId, o.file)));
  return worker(accountId, (tx) => tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${INSTAGRAM_POSTS_BUCKET}
    AND id = ANY(${orphans.map((o) => o.id)}::uuid[])`);
}
