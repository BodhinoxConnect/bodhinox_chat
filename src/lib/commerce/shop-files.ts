/**
 * Online store → Files: where a media library file is used in the shop, and removing one safely. The library's own delete
 * (media-library.ts) keeps the stored object only for what it knows about, so a file the shop uses anywhere here is only
 * taken out of the library: the object stays and the shop keeps showing it.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { canDeleteMedia, isMediaId, MediaLibraryError, prepareLibraryDelete, webFormsOffering, type DeleteDecision, type Viewer } from '@/lib/inbox/media-library';

export const FILE_USE_KINDS = ['design', 'draft', 'product', 'category', 'collection', 'post', 'link_page'] as const;
export type FileUseKind = (typeof FILE_USE_KINDS)[number];
/** `name` is empty for the design, the drafts and the link page. */
export interface FileUse { kind: FileUseKind; name: string }

async function selectUses(tx: TenantTransaction, accountId: string, id: string): Promise<FileUse[]> {
  // Designs and listings refer to a file as media:<id>; the id is a checked uuid, so it holds no LIKE wildcard.
  const like = `%media:${id}%`, ref = `media:${id}`;
  return tx.$queryRaw<FileUse[]>`
    SELECT 'design' AS kind, '' AS name WHERE EXISTS (SELECT 1 FROM shop_storefronts WHERE account_id=${accountId}::uuid
      AND (document::text LIKE ${like} OR theme::text LIKE ${like}))
      -- An older version can be brought back.
      OR EXISTS (SELECT 1 FROM shop_theme_versions WHERE account_id=${accountId}::uuid AND (document::text LIKE ${like} OR theme::text LIKE ${like}))
    UNION ALL SELECT 'draft', '' WHERE EXISTS (SELECT 1 FROM shop_storefronts WHERE account_id=${accountId}::uuid AND draft::text LIKE ${like})
      OR EXISTS (SELECT 1 FROM shop_theme_drafts WHERE account_id=${accountId}::uuid AND document::text LIKE ${like})
      OR EXISTS (SELECT 1 FROM shop_publish_plans WHERE account_id=${accountId}::uuid AND status IN ('waiting','live')
        AND (document::text LIKE ${like} OR before::text LIKE ${like}))
    UNION ALL (SELECT 'product', p.name FROM shop_products p WHERE p.account_id=${accountId}::uuid AND (p.digital_media_id=${id}::uuid
      OR EXISTS (SELECT 1 FROM shop_product_images i WHERE i.account_id=p.account_id AND i.product_id=p.id AND i.media_id=${id}::uuid))
      ORDER BY p.name LIMIT 20)
    UNION ALL (SELECT 'category', name FROM shop_categories WHERE account_id=${accountId}::uuid AND image=${ref} ORDER BY name LIMIT 20)
    UNION ALL (SELECT 'collection', title FROM shop_collections WHERE account_id=${accountId}::uuid AND image=${ref} ORDER BY title LIMIT 20)
    UNION ALL (SELECT 'post', title FROM shop_posts WHERE account_id=${accountId}::uuid AND (image=${ref} OR body LIKE ${like}) ORDER BY title LIMIT 20)
    UNION ALL SELECT 'link_page', '' FROM shop_link_page WHERE account_id=${accountId}::uuid
      AND (image=${ref} OR background_video=${ref} OR gallery @> jsonb_build_array(jsonb_build_object('id', ${id}::text)))`;
}

export async function fileUses(ctx: TenantContext, id: string): Promise<FileUse[]> {
  if (!isMediaId(id)) throw new MediaLibraryError('Media not found', 'not_found', 404);
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    return selectUses(tx, ctx.accountId, id);
  });
}

/** Delete, or only hide from the library when the shop (or anything else) still uses the file. */
export async function prepareShopFileDelete(ctx: TenantContext, id: string, viewer: Viewer): Promise<DeleteDecision> {
  if (!isMediaId(id)) throw new MediaLibraryError('Media not found', 'not_found', 404);
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    if (!(await selectUses(tx, ctx.accountId, id)).length) return prepareLibraryDelete(tx, ctx.accountId, id, viewer);
    const [row] = await tx.$queryRaw<{ uploaded_by: string | null }[]>`SELECT uploaded_by FROM media_objects
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND in_library AND deleted_at IS NULL FOR UPDATE`;
    if (!row) throw new MediaLibraryError('Media not found', 'not_found', 404);
    if (!canDeleteMedia(viewer, row.uploaded_by)) throw new MediaLibraryError('Only an admin or the uploader can delete this file', 'forbidden', 403);
    await tx.$executeRaw`UPDATE media_objects SET in_library=false WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    return { outcome: 'hidden', references: [], retained: false, ...(await webFormsOffering(tx, ctx.accountId, id)) };
  });
}
