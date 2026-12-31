// Backlog 189: the library file a web form offers after it was sent. Works for staff (app role) and for the public side (worker role).
import type { TenantTransaction } from '@/lib/db/tenant';
import { MEDIA_LIBRARY_BUCKET } from '@/lib/inbox/media-library';

export interface OfferedFile { bucket: string; objectKey: string; contentType: string; filename: string }

/**
 * The file while it is in this workspace's media library, else null. Taking a file out of the library stops its download at
 * once, also when the library keeps the stored object because something still uses it.
 */
export async function offeredFile(tx: TenantTransaction, accountId: string, mediaId: string | null): Promise<OfferedFile | null> {
  if (!mediaId) return null;
  const [row] = await tx.$queryRaw<{ object_key: string; content_type: string; original_name: string | null }[]>`
    SELECT object_key, content_type, original_name FROM media_objects
    WHERE account_id=${accountId}::uuid AND id=${mediaId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND in_library AND deleted_at IS NULL`;
  if (!row) return null;
  return { bucket: MEDIA_LIBRARY_BUCKET, objectKey: row.object_key, contentType: row.content_type, filename: row.original_name || row.object_key.split('/').pop() || 'file' };
}
