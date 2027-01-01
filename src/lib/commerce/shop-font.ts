/**
 * The shop's own font (backlog 297, behind PAGE_DESIGN_ENABLED): storing an uploaded WOFF2 file. It is kept beside the media library, not
 * in it, so nobody can send it in a chat; the generic media routes can neither add nor change a file of its folder (media-library.ts). The
 * theme names it as media:<id> (ShopThemeSettings.ownFont), which is also what keeps it from being cleaned away. The same file again is the
 * same object. A font that is replaced stays: an older version of the design can be brought back.
 */
import { createHash } from 'node:crypto';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import { SHOP_FONT_TYPE, shopFontPath } from '@/lib/storage/policy';
import { putMedia } from '@/lib/storage/server';
import { isWoff2, withoutMetadata } from './shop-font-file';
import { StoreError } from './store-settings';

const BUCKET = 'chat-media';

/** The stored font's id. One that was marked as deleted is in use again: its file has just been written anew. */
const keepFont = async (tx: TenantTransaction, accountId: string, path: string): Promise<string | null> =>
  (await tx.$queryRaw<{ id: string }[]>`UPDATE media_objects SET deleted_at=NULL
    WHERE account_id=${accountId}::uuid AND bucket=${BUCKET} AND object_key=${path} AND content_type=${SHOP_FONT_TYPE} RETURNING id::text AS id`)[0]?.id ?? null;

/** Checks and stores a font file; `url` is the signed-in address for the builder's preview. */
export async function saveShopFont(ctx: TenantContext & { userId: string }, bytes: Uint8Array): Promise<{ id: string; url: string }> {
  await withTenant(ctx, (tx) => requireFeature(tx, ctx.accountId, 'storefront'));
  if (!(await isWoff2(bytes))) throw new StoreError('invalid', { field: 'font' });
  const font = withoutMetadata(bytes), path = shopFontPath(ctx.accountId, createHash('sha256').update(font).digest('hex'));
  // Always stored, also when its row is there: the file itself may be missing, and the same bytes only write the same object again.
  await putMedia(ctx, BUCKET, path, font, SHOP_FONT_TYPE, true);
  const id = await withTenant(ctx, (tx) => keepFont(tx, ctx.accountId, path));
  if (!id) throw new StoreError('not_found');
  return { id, url: mediaObjectUrl(BUCKET, path) };
}
