// ============================================================
// Saved replies of kind 'media' (S12): one file of the media library with an
// optional caption. The file is named by its id, and quick_reply_media's keys
// hold account_id, so it is always a file of the same workspace. It must be in
// the library when the reply is saved, listed and sent: after a delete from the
// library the reply stays with its name and caption, answers media: null, and
// cannot be sent until another file is chosen.
// ============================================================

import { Prisma } from '@prisma/client';

import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { mediaObjectUrl } from '@/lib/storage/client';
import { isMediaId, MEDIA_LIBRARY_BUCKET, MEDIA_LIBRARY_SUBFOLDER, mediaKindOf, MediaLibraryError, type MediaKind } from './media-library';
import { CAPTION_TOO_LONG, REPLY_CAPTION_MAX } from './quick-reply-media-flag';

const t = getT('Api.quickReplies');

const unavailable = (status: number) => new MediaLibraryError(t('mediaUnavailable'), 'media_unavailable', status);

type Row = Record<string, unknown>;
interface FileRow { id: string; quick_reply_id: string; object_key: string; content_type: string; original_name: string | null }

/** Adds { media_id, media_type, media: { type, url, filename } } to the media replies among the rows; the others stay as they are. */
export async function withReplyMedia(ctx: TenantContext, rows: Row[]): Promise<Row[]> {
  const ids = rows.filter((row) => row.kind === 'media').map((row) => String(row.id));
  if (!ids.length) return rows;
  const files = await withTenant(ctx, (tx) => tx.$queryRaw<FileRow[]>`
    SELECT m.id::text, q.quick_reply_id::text, m.object_key, m.content_type, m.original_name
    FROM quick_reply_media q JOIN media_objects m ON m.account_id=q.account_id AND m.id=q.media_id
    WHERE q.account_id=${ctx.accountId}::uuid AND q.quick_reply_id = ANY(${ids}::uuid[])
      AND m.bucket=${MEDIA_LIBRARY_BUCKET} AND m.in_library AND m.deleted_at IS NULL`);
  const byReply = new Map(files.map((file) => [file.quick_reply_id, file]));
  return rows.map((row) => {
    if (row.kind !== 'media') return row;
    const file = byReply.get(String(row.id));
    const type = file ? mediaKindOf(file.content_type) : null;
    return {
      ...row,
      media_id: file?.id ?? null,
      media_type: type,
      media: file ? { type, url: mediaObjectUrl(MEDIA_LIBRARY_BUCKET, file.object_key), filename: file.original_name || file.object_key.split('/').pop() || 'file' } : null,
    };
  });
}

/**
 * Creates a media reply, or turns the one with `id` into it (null: no such reply here). `body` is the request's
 * { media_id, media_type, content_text? }. Throws MediaLibraryError (400) when the file is not in this workspace's library
 * or is of another type. `extras` are the fields of quick-reply-files.ts: a media reply may be private too, but holds no list of files.
 */
export async function saveMediaReply(ctx: TenantContext, title: string | undefined, body: Row,
  extras: { fileIds?: string[]; private?: boolean }, id?: string): Promise<Row | null> {
  const { media_id: mediaId, media_type: type } = body;
  const caption = typeof body.content_text === 'string' && type !== 'audio' ? body.content_text.trim() || null : null;
  if (caption && caption.length > REPLY_CAPTION_MAX) throw new MediaLibraryError(CAPTION_TOO_LONG, 'caption_too_long');
  if (extras.fileIds?.length) throw new MediaLibraryError('Only a text reply can hold files.', 'files_text_only');
  if (!isMediaId(mediaId)) throw unavailable(400);
  if (id !== undefined && !isMediaId(id)) return null;
  const row = await withTenant(ctx, async (tx) => {
    // Locked against a delete from the media library, which takes the same row.
    const [file] = await tx.$queryRaw<{ content_type: string }[]>`
      SELECT content_type FROM media_objects WHERE account_id=${ctx.accountId}::uuid AND id=${mediaId}::uuid
        AND bucket=${MEDIA_LIBRARY_BUCKET} AND in_library AND deleted_at IS NULL FOR SHARE`;
    if (!file || mediaKindOf(file.content_type) !== (type as MediaKind)) throw unavailable(400);
    if (id !== undefined && extras.private) {
      const [shared] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM quick_replies
        WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND owner_user_id IS NULL`;
      if (shared) throw new MediaLibraryError('A shared reply cannot be made private.', 'already_shared', 409);
    }
    const [saved] = await tx.$queryRaw<Row[]>(id === undefined
      ? Prisma.sql`INSERT INTO quick_replies (account_id, user_id, title, kind, content_text, owner_user_id)
          VALUES (${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${title}, 'media', ${caption}, ${extras.private ? ctx.userId : null}::uuid) RETURNING *`
      : Prisma.sql`UPDATE quick_replies SET title=COALESCE(${title ?? null}, title), kind='media', content_text=${caption},
          interactive_payload=NULL, files='[]'::jsonb, owner_user_id=CASE WHEN ${extras.private === false}::boolean THEN NULL ELSE owner_user_id END, updated_at=now()
          WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid RETURNING *`);
    if (!saved) return null;
    await tx.$executeRaw`
      INSERT INTO quick_reply_media (account_id, quick_reply_id, media_id)
      VALUES (${ctx.accountId}::uuid, ${String(saved.id)}::uuid, ${mediaId}::uuid)
      ON CONFLICT (account_id, quick_reply_id) DO UPDATE SET media_id=EXCLUDED.media_id`;
    return saved;
  });
  return row && (await withReplyMedia(ctx, [row]))[0];
}

/** A reply that became text or buttons no longer has a file. */
export async function dropReplyMedia(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM quick_reply_media WHERE account_id=${accountId}::uuid AND quick_reply_id=${id}::uuid`;
}

/**
 * The check on send (a phone's list can be old): refuses (409) a library file that this workspace does not have, or that a
 * saved reply uses and that left the library. Any other address is not a saved reply's file and keeps its own checks.
 */
export async function assertReplyMediaSendable(ctx: TenantContext, mediaUrl: unknown): Promise<void> {
  // The origin does not matter here: a full address of this app names the same file.
  if (typeof mediaUrl !== 'string' || !URL.canParse(mediaUrl, 'http://app')) return;
  const { pathname, searchParams } = new URL(mediaUrl, 'http://app');
  const key = searchParams.get('key') ?? '';
  if (pathname !== '/api/media/object' || searchParams.get('bucket') !== MEDIA_LIBRARY_BUCKET || key.split('/')[1] !== MEDIA_LIBRARY_SUBFOLDER) return;
  const [file] = await withTenant(ctx, (tx) => tx.$queryRaw<{ gone: boolean }[]>`
    SELECT NOT m.in_library AND EXISTS (SELECT 1 FROM quick_reply_media q JOIN quick_replies r ON r.account_id=q.account_id AND r.id=q.quick_reply_id
      WHERE q.account_id=m.account_id AND q.media_id=m.id AND r.kind='media') AS gone
    FROM media_objects m WHERE m.account_id=${ctx.accountId}::uuid AND m.bucket=${MEDIA_LIBRARY_BUCKET} AND m.object_key=${key} AND m.deleted_at IS NULL`);
  if (!file || file.gone) throw unavailable(409);
}
