import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Prisma } from '@prisma/client';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { getWorkerPrisma } from '@/lib/db/prisma';
import {
  authorizeObject,
  storageKey,
  validateUpload,
  type MediaContext,
} from './policy';
import { mediaObjectUrl } from './client';
import { parseByteRange } from '@/lib/media/byte-range';
import { releaseStorage, reserveStorage } from '@/lib/billing/limits';

let client: S3Client | undefined;
const S3_SETTINGS = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
/** Whether private object storage is configured at all (without it nothing was ever stored). */
export function storageConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return S3_SETTINGS.every((name) => !!env[name]);
}
function s3() {
  for (const name of S3_SETTINGS)
    if (!process.env[name])
      throw new Error(`Missing required configuration: ${name}`);
  client ??= new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'auto',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    },
  });
  return client;
}
export async function putMedia(
  context: MediaContext,
  bucket: string,
  path: string,
  body: Uint8Array,
  contentType: string,
  upsert = false,
  worker = false,
  enforceStorage = !worker,
  /** Ends a store that does not finish, which then counts as failed. */
  signal?: AbortSignal
) {
  authorizeObject(bucket, path, context, 'write');
  validateUpload(bucket, contentType, body.byteLength, path);
  // The bytes are checked and recorded in one locked transaction before the
  // put, so concurrent uploads cannot each pass on the same total. A member's
  // upload must fit the plan's storage; media the system stores for customers
  // (inbound messages, worker) is never refused, unless the caller asks (website chat
  // visitors' uploads, which are anonymous).
  const db = worker ? getWorkerPrisma() : undefined;
  const reservation = await withTenant(
    context,
    (tx) =>
      reserveStorage(tx, {
        accountId: context.accountId,
        uploadedBy: context.userId ?? null,
        bucket,
        objectKey: path,
        contentType,
        bytes: body.byteLength,
        upsert,
        enforce: enforceStorage,
      }),
    db
  );
  try {
    await s3().send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: storageKey(bucket, path, context),
        Body: body,
        ContentType: contentType,
        ...(upsert ? {} : { IfNoneMatch: '*' }),
      }),
      { abortSignal: signal }
    );
  } catch (error) {
    await withTenant(
      context,
      (tx) => releaseStorage(tx, context.accountId, reservation),
      db
    ).catch(() => undefined);
    throw error;
  }
  await withTenant(
    context,
    (tx) =>
      tx.$executeRaw`INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES(${context.accountId}::uuid,${context.userId ?? null}::uuid,${bucket},${path},${contentType},${body.byteLength}) ON CONFLICT(account_id,bucket,object_key) DO UPDATE SET content_type=EXCLUDED.content_type,byte_size=EXCLUDED.byte_size`,
    worker ? getWorkerPrisma() : undefined
  );
}
/**
 * The stored object's row, or none when the caller may not read it. Chat media that a
 * message carries is readable only with that message's conversation (agent visibility
 * AND per-channel team access, conversationVisibleSql): an agent or viewer gets it when
 * the object is in the media library, when no message carries it (their own upload
 * before sending, a template header; not a file left from a message the customer
 * deleted or a clear removed, whose row message-revoke.ts or chat-delete-job.ts marks), or when a message carrying it is in a
 * conversation they can see. Owners, admins, the worker and the public shop (role
 * 'owner') read as before. Messages carry the object as mediaObjectUrl(bucket, key),
 * found through messages_media_url_idx.
 */
export async function readableMediaObject(tx: TenantTransaction, context: MediaContext, bucket: string, path: string) {
  const guarded = bucket === 'chat-media' && visibilityRestricted(context.role);
  const url = mediaObjectUrl(bucket, path);
  const carried = Prisma.sql`m.account_id=o.account_id AND m.media_url LIKE '/api/media/object?%'
    AND md5(m.media_url)=md5(${url}) AND m.media_url=${url}`;
  return tx.$queryRaw<{ content_type: string; byte_size: bigint }[]>`SELECT o.content_type,o.byte_size FROM media_objects o
    WHERE o.account_id=${context.accountId}::uuid AND o.bucket=${bucket} AND o.object_key=${path}
    ${guarded ? Prisma.sql`AND (o.in_library
      OR (o.conversation_id IS NULL AND o.contact_id IS NULL AND o.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE ${carried}))
      OR EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
        WHERE ${carried} AND ${conversationVisible('c')}))` : Prisma.empty}`;
}
/** The checks in front of every byte of a stored object. */
async function readableRow(context: MediaContext, bucket: string, path: string) {
  authorizeObject(bucket, path, context, 'read');
  const rows = await withTenant(context, (tx) => readableMediaObject(tx, context, bucket, path));
  // An unknown key and one the caller may not read are the same "not found".
  if (!rows[0]) throw new Error('Media not found');
  return rows[0];
}
export async function getMedia(
  context: MediaContext,
  bucket: string,
  path: string
) {
  const row = await readableRow(context, bucket, path);
  const object = await s3().send(
    new GetObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: storageKey(bucket, path, context),
    })
  );
  return { object, contentType: row.content_type };
}
/** The part of a stored object a Range header (singleRange) asks for, after the same checks as getMedia; `part` is null when it lies past the end. */
export async function getMediaRange(context: MediaContext, bucket: string, path: string, header: string) {
  const row = await readableRow(context, bucket, path);
  const size = Number(row.byte_size);
  const range = parseByteRange(header, size);
  if (!range || range === 'unsatisfiable') return { contentType: row.content_type, size, part: null };
  const object = await getPrivateObjectRange(storageKey(bucket, path, context), range);
  return {
    contentType: row.content_type,
    size,
    part: {
      body: object.body,
      length: object.length ?? range.end - range.start + 1,
      contentRange: object.contentRange ?? `bytes ${range.start}-${range.end}/${size}`,
    },
  };
}
export async function removeMedia(
  context: MediaContext,
  bucket: string,
  path: string,
  worker = false
) {
  authorizeObject(bucket, path, context, 'write');
  await s3().send(
    new DeleteObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: storageKey(bucket, path, context),
    })
  );
  await withTenant(
    context,
    (tx) =>
      tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${context.accountId}::uuid AND bucket=${bucket} AND object_key=${path}`,
    worker ? getWorkerPrisma() : undefined
  );
}
/** The object in our own storage a media address names, or null for any other address. */
export function ownMediaObject(url: string): { bucket: string; key: string } | null {
  const origin =
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    'http://localhost:3000';
  const parsed = new URL(url, origin);
  if (
    parsed.origin !== new URL(origin).origin ||
    parsed.pathname !== '/api/media/object'
  )
    return null;
  return { bucket: parsed.searchParams.get('bucket') || '', key: parsed.searchParams.get('key') || '' };
}
/**
 * The first 64 bytes, the size and the stored type of a file in our own storage (A02). Null when the address is not one of
 * ours, or the member may not read it (another workspace's file, a file of a chat they cannot see). A storage failure throws.
 */
export async function getMediaHead(context: MediaContext, url: unknown): Promise<{ contentType: string; size: number; head: Uint8Array } | null> {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let own: ReturnType<typeof ownMediaObject>;
  try {
    own = ownMediaObject(url);
    if (own) authorizeObject(own.bucket, own.key, context, 'read');
  } catch { return null; }
  if (!own) return null;
  const { bucket, key } = own;
  const [row] = await withTenant(context, (tx) => readableMediaObject(tx, context, bucket, key));
  if (!row) return null;
  const object = await s3().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: storageKey(bucket, key, context), Range: 'bytes=0-63' }));
  const size = Number(object.ContentRange?.split('/')[1] ?? object.ContentLength);
  const head = await object.Body?.transformToByteArray();
  if (!head || !Number.isSafeInteger(size)) throw new Error('Media could not be read');
  return { contentType: row.content_type.split(';')[0].trim().toLowerCase(), size, head };
}
/**
 * Provider links are minted at dispatch time; persisted media references remain private proxy URLs. `servedAs` is the
 * type the link answers with, when the stored one is not exact enough for the provider.
 */
export async function providerMediaUrl(
  accountId: string,
  url: string,
  servedAs?: string
): Promise<string> {
  const own = ownMediaObject(url);
  if (!own) return url;
  const { bucket, key } = own;
  const context = { accountId, role: 'agent' as const };
  authorizeObject(bucket, key, context, 'read');
  const found = await withTenant(
    context,
    (tx) =>
      tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${bucket} AND object_key=${key}`,
    getWorkerPrisma()
  );
  if (!found.length) throw new Error('Media not found in this workspace');
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: storageKey(bucket, key, context),
      ...(servedAs ? { ResponseContentType: servedAs } : {}),
    }),
    { expiresIn: 900 }
  );
}
export function createServerStorageFacade(
  context: MediaContext,
  worker = true
) {
  return {
    from(bucket: string) {
      return {
        async upload(
          path: string,
          body: Uint8Array | Blob | File,
          options: {
            contentType?: string;
            cacheControl?: string;
            upsert?: boolean;
          } = {}
        ) {
          try {
            const bytes =
              body instanceof Uint8Array
                ? body
                : new Uint8Array(await body.arrayBuffer());
            const contentType =
              options.contentType ??
              (body instanceof Blob ? body.type : undefined) ??
              'application/octet-stream';
            await putMedia(
              context,
              bucket,
              path,
              bytes,
              contentType,
              options.upsert,
              worker
            );
            return { data: { path }, error: null };
          } catch {
            return { data: null, error: { message: 'Media storage failed' } };
          }
        },
        getPublicUrl(path: string) {
          authorizeObject(bucket, path, context, 'read');
          return { data: { publicUrl: mediaObjectUrl(bucket, path) } };
        },
        async remove(paths: string[]) {
          try {
            if (
              !Array.isArray(paths) ||
              paths.length > 100 ||
              paths.some((path) => typeof path !== 'string')
            )
              throw new Error('Invalid object paths');
            for (const path of paths)
              authorizeObject(bucket, path, context, 'write');
            for (const path of paths)
              await removeMedia(context, bucket, path, worker);
            return { error: null };
          } catch {
            return { error: { message: 'Media removal failed' } };
          }
        },
      };
    },
  };
}

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/**
 * Deletes every stored object of one workspace: media, avatars, exports and reports all
 * live under "<account id>/" (storageKey, exportObjectKey, reportObjectKey). At most
 * `maxPages` listings of 1000 keys per call; `done` is true once the prefix is empty.
 * Used only by the closed-workspace purge, after the workspace's rows are gone.
 */
export async function deleteWorkspaceObjects(accountId: string, maxPages = 20): Promise<{ deleted: number; done: boolean }> {
  if (!ACCOUNT_ID.test(accountId)) throw new Error('Invalid workspace identity');
  const prefix = `${accountId}/`;
  let deleted = 0;
  for (let page = 0; page < maxPages; page++) {
    // Always re-list from the start: the previous page's keys are gone.
    const listed = await s3().send(new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, Prefix: prefix, MaxKeys: 1000 }));
    const keys = (listed.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k && k.startsWith(prefix));
    if (!keys.length) return { deleted, done: true };
    const result = await s3().send(new DeleteObjectsCommand({
      Bucket: process.env.S3_BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    }));
    if (result.Errors?.length) throw new Error('Workspace storage delete failed');
    deleted += keys.length;
  }
  return { deleted, done: false };
}

/**
 * Private objects that are not media library entries (Khaga Support files): stored, read and deleted
 * by exact storage key, with no media_objects row and no plan storage reservation. Callers build the
 * key with a policy.ts helper that pins it under the workspace prefix (supportStorageKey).
 */
export async function putPrivateObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  await s3().send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key, Body: body, ContentType: contentType, IfNoneMatch: '*' }));
}
export async function getPrivateObject(key: string, signal?: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; size: number | undefined }> {
  const object = await s3().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), { abortSignal: signal });
  if (!object.Body) throw new Error('Object not found');
  return { body: object.Body.transformToWebStream() as ReadableStream<Uint8Array>, size: object.ContentLength };
}
/** A presigned GET for one private object (the support link's files/url: the SOP app fetches it server side). */
export async function privateObjectUrl(key: string, expiresIn: number): Promise<string> {
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), { expiresIn });
}
export async function deletePrivateObjects(keys: string[], signal?: AbortSignal): Promise<void> {
  if (!keys.length) return;
  if (keys.length > 1000) throw new Error('Too many objects');
  const result = await s3().send(new DeleteObjectsCommand({
    Bucket: process.env.S3_BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
  }), { abortSignal: signal });
  if (result.Errors?.length) throw new Error('Object delete failed');
}
/** Stores a private object unless its key is already taken ('exists'): a repeated upload or a job run again changes nothing. */
export async function putPrivateObjectOnce(key: string, body: Uint8Array, contentType: string): Promise<'stored' | 'exists'> {
  try {
    await putPrivateObject(key, body, contentType);
    return 'stored';
  } catch (error) {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e?.name === 'PreconditionFailed' || e?.$metadata?.httpStatusCode === 412) return 'exists';
    throw error;
  }
}
/** Whether a storage read failed because the object is not there (rather than storage being unreachable). */
export function isMissingObject(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}
/** One private object, or the byte range `start`-`end` (inclusive) of it, streamed. `contentRange` is storage's own header. */
export async function getPrivateObjectRange(key: string, range?: { start: number; end?: number }): Promise<{
  body: ReadableStream<Uint8Array>; length: number | undefined; total: number | undefined; contentRange: string | undefined;
}> {
  const object = await s3().send(new GetObjectCommand({
    Bucket: process.env.S3_BUCKET, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end ?? ''}` } : {}),
  }));
  if (!object.Body) throw new Error('Object not found');
  const total = /\/(\d+)$/.exec(object.ContentRange ?? '')?.[1];
  return {
    body: object.Body.transformToWebStream() as ReadableStream<Uint8Array>,
    length: object.ContentLength,
    total: total ? Number(total) : object.ContentLength,
    contentRange: object.ContentRange,
  };
}
/** S3 parts other than the last must be at least 5 MiB; 8 MiB keeps memory bounded. */
const PRIVATE_PART_BYTES = 8 * 1024 * 1024;
export interface PrivateObjectSink {
  write(chunk: Uint8Array): Promise<void>;
  /** Completes the object; returns its size in bytes. */
  finish(): Promise<number>;
  /** Discards everything written (best effort). */
  abort(): Promise<void>;
}
/**
 * Streams a private object as a multipart upload, about one part in memory. Nothing is visible under the key until
 * finish(); writing the same key again replaces it, so a retried job is safe. The caller pins the key to its workspace.
 */
export function privateObjectSink(key: string, contentType: string): PrivateObjectSink {
  const target = { Bucket: process.env.S3_BUCKET, Key: key };
  const parts: { ETag: string | undefined; PartNumber: number }[] = [];
  let uploadId: string | undefined;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  const flush = async () => {
    if (!uploadId) {
      uploadId = (await s3().send(new CreateMultipartUploadCommand({ ...target, ContentType: contentType }))).UploadId;
      if (!uploadId) throw new Error('Upload could not start');
    }
    const body = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    const PartNumber = parts.length + 1;
    const uploaded = await s3().send(new UploadPartCommand({ ...target, UploadId: uploadId, PartNumber, Body: body }));
    parts.push({ ETag: uploaded.ETag, PartNumber });
  };
  return {
    async write(chunk) {
      if (!chunk.byteLength) return;
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      total += chunk.byteLength;
      if (pendingBytes >= PRIVATE_PART_BYTES) await flush();
    },
    async finish() {
      if (pendingBytes > 0 || parts.length === 0) await flush();
      await s3().send(new CompleteMultipartUploadCommand({ ...target, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
      return total;
    },
    async abort() {
      pending = [];
      if (uploadId) await s3().send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId })).catch(() => undefined);
    },
  };
}
