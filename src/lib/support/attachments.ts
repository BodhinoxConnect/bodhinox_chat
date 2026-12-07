// Khaga Support files and screenshots (plan §3): upload as a member's draft, read through a
// session-checked route, and delete while still a draft. Bytes live in object storage under the
// workspace prefix (supportStorageKey), never behind a presigned URL a member's browser sees.
//
// Upload order: check and re-encode the bytes, then record the draft row (under a per-member lock
// that holds the 30-draft limit), then store the object; if the store fails the row is removed
// again. A row whose store never finished (the process died) is swept with the 30-day drafts.
// Logs carry codes and byte counts only, never names or content.

import { createHash, randomUUID } from 'node:crypto';
import { withTenant } from '@/lib/db/tenant';
import { supportDraftPath, supportStorageKey } from '@/lib/storage/policy';
import { getPrivateObject, putPrivateObject, storageConfigured } from '@/lib/storage/server';
import { deleteSupportObjects } from './objects';
import { checkSupportFile, isSupportImage, SUPPORT_FILE_LIMITS, SupportFileError, type SupportMime } from './file-sniff';
import { reencodeSupportImage } from './support-image';
import { SupportError, tenant, toAttachmentView, type AttachmentRow, type SupportAttachmentView, type SupportCtx } from './support';

export type UploadKind = 'file' | 'screenshot';

function storageReady(): void {
  if (!storageConfigured()) throw new SupportError('storage_unavailable');
}

/** Checks, re-encodes (images) and stores one upload as the member's draft. */
export async function uploadSupportFile(ctx: SupportCtx, file: { bytes: Uint8Array; name: string; type: string }, kind: UploadKind):
  Promise<SupportAttachmentView> {
  storageReady();
  let checked: { mime: SupportMime; name: string };
  let bytes = file.bytes;
  let width: number | null = null;
  let height: number | null = null;
  try {
    checked = checkSupportFile(file.bytes, file.name, file.type, kind);
    if (isSupportImage(checked.mime)) {
      const image = await reencodeSupportImage(file.bytes, checked.mime, kind);
      bytes = image.bytes;
      width = image.width;
      height = image.height;
      if (image.mime !== checked.mime) checked = { mime: image.mime, name: checked.name.replace(/\.[a-z0-9]+$/i, '') + '.webp' };
    }
  } catch (error) {
    if (error instanceof SupportFileError) throw new SupportError(error.code === 'empty' ? 'invalid' : error.code);
    throw error;
  }
  const id = randomUUID();
  const path = supportDraftPath(ctx.accountId, ctx.userId, id);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const row = await withTenant(tenant(ctx), async (tx) => {
    // One member's uploads serialize here, so two at once cannot both pass the draft limit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`support-drafts:${ctx.accountId}:${ctx.userId}`}, 0))`;
    const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM support_attachments
      WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid AND state = 'draft'`;
    if ((count?.n ?? 0) >= SUPPORT_FILE_LIMITS.draftFiles) throw new SupportError('draft_limit');
    const [inserted] = await tx.$queryRaw<AttachmentRow[]>`INSERT INTO support_attachments(id, account_id, user_id, kind, name,
        mime, size, width, height, sha256, object_key)
      VALUES (${id}::uuid, ${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${kind}, ${checked.name}, ${checked.mime}, ${bytes.byteLength},
        ${width}, ${height}, ${sha256}, ${path})
      RETURNING id::text, kind, name, mime, size, width, height, scan_state`;
    return inserted;
  });
  try {
    await putPrivateObject(supportStorageKey(ctx.accountId, path), bytes, checked.mime);
  } catch (error) {
    await withTenant(tenant(ctx), (tx) => tx.$executeRaw`DELETE FROM support_attachments
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND state = 'draft'`).catch(() => undefined);
    console.error('Khaga Support upload failed', error instanceof Error ? error.name : 'unknown', { bytes: bytes.byteLength });
    throw new SupportError('storage_unavailable');
  }
  return toAttachmentView(row);
}

export interface SupportFileStream {
  body: ReadableStream<Uint8Array>;
  headers: Record<string, string>;
}

/** RFC 6266 filename: an ASCII fallback plus the UTF-8 name. */
function contentDisposition(inline: boolean, name: string): string {
  // eslint-disable-next-line no-control-regex -- header-safe ASCII fallback
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * One attachment the caller may read (RLS: their own draft, or a file on a thread they can see),
 * streamed with download-safe headers: re-encoded images inline, everything else as a download;
 * never sniffed, never scripted (CSP default-src 'none'; sandbox), never cached.
 */
export async function readSupportFile(ctx: SupportCtx, id: string): Promise<SupportFileStream> {
  const [row] = await withTenant(tenant(ctx), (tx) => tx.$queryRaw<{ name: string; mime: string; size: number; object_key: string }[]>`
    SELECT name, mime, size, object_key FROM support_attachments WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`);
  if (!row) throw new SupportError('not_found');
  storageReady();
  const object = await getPrivateObject(supportStorageKey(ctx.accountId, row.object_key)).catch(() => {
    throw new SupportError('not_found');
  });
  return {
    body: object.body,
    headers: {
      'Content-Type': row.mime,
      'Content-Length': String(object.size ?? row.size),
      'Content-Disposition': contentDisposition(isSupportImage(row.mime), row.name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
    },
  };
}

/** The member removes one of their draft files (a sent file stays with its message). */
export async function deleteSupportDraftFile(ctx: SupportCtx, id: string): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [row] = await tx.$queryRaw<{ object_key: string }[]>`SELECT object_key FROM support_attachments
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND user_id = ${ctx.userId}::uuid AND state = 'draft' FOR UPDATE`;
    if (!row) throw new SupportError('not_found');
    await deleteSupportObjects(ctx.accountId, [row.object_key]);
    await tx.$executeRaw`DELETE FROM support_attachments WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
  });
}

/** The member's own draft files (the composer's tray), newest last. */
export async function listSupportDraftFiles(ctx: SupportCtx): Promise<SupportAttachmentView[]> {
  const rows = await withTenant(tenant(ctx), (tx) => tx.$queryRaw<AttachmentRow[]>`SELECT id::text, kind, name, mime, size, width,
      height, scan_state FROM support_attachments
    WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid AND state = 'draft' ORDER BY created_at, id`);
  return rows.map(toAttachmentView);
}
