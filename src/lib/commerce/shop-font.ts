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
import { isWoff2 } from './shop-font-file';
import { StoreError } from './store-settings';

const BUCKET = 'chat-media';

const findFont = async (tx: TenantTransaction, accountId: string, path: string): Promise<string | null> =>
  (await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${BUCKET} AND object_key=${path} AND content_type=${SHOP_FONT_TYPE} AND deleted_at IS NULL`)[0]?.id ?? null;

/** Checks and stores a font file; `url` is the signed-in address for the builder's preview. */
export async function saveShopFont(ctx: TenantContext & { userId: string }, bytes: Uint8Array): Promise<{ id: string; url: string }> {
  await withTenant(ctx, (tx) => requireFeature(tx, ctx.accountId, 'storefront'));
  if (!(await isWoff2(bytes))) throw new StoreError('invalid', { field: 'font' });
  const path = shopFontPath(ctx.accountId, createHash('sha256').update(bytes).digest('hex'));
  const known = await withTenant(ctx, (tx) => findFont(tx, ctx.accountId, path));
  // upsert: a second upload of the same bytes at the same moment writes the same object.
  if (!known) await putMedia(ctx, BUCKET, path, bytes, SHOP_FONT_TYPE, true);
  const id = known ?? await withTenant(ctx, (tx) => findFont(tx, ctx.accountId, path));
  if (!id) throw new StoreError('not_found');
  return { id, url: mediaObjectUrl(BUCKET, path) };
}
