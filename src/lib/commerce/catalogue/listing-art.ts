/**
 * The picture, words and search listing of a category or a collection, and
 * the order the owner put them in. A picture is a library image
 * ('media:<id>') or an https address; a library image is public only while a
 * published collection or a live category names it (catalogueMediaIds).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import { mediaIdOf } from '../shop-templates';
import { asBody, auditCatalogue, CatalogueError, has, isId, SEO_DESCRIPTION_MAX, SEO_TITLE_MAX } from './products';

export const CATEGORY_DESCRIPTION_MAX = 2000;
/** The most ids one reorder takes. */
export const MAX_REORDER = 500;

const MEDIA_REF = /^media:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface ListingArt {
  image: string | null;
  seo_title: string | null;
  seo_description: string | null;
}
export const NO_ART: ListingArt = { image: null, seo_title: null, seo_description: null };

/** A library image or an https address without credentials; null or '' clears it. */
export function parseListingImage(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) throw new CatalogueError('invalid', 'image');
  if (MEDIA_REF.test(value)) return value;
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new CatalogueError('invalid', 'image'); }
  if (!value.startsWith('https://') || parsed.username || parsed.password) throw new CatalogueError('invalid', 'image');
  return value;
}

function seoLine(value: unknown, max: number, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new CatalogueError('invalid', field);
  const text = value.replace(/\s+/g, ' ').trim();
  if (CONTROL.test(text) || text.length > max) throw new CatalogueError('invalid', field);
  return text || null;
}

/** The picture and search listing from a create or patch body, over what there is now. */
export function parseListingArt(raw: unknown, current: ListingArt = NO_ART): ListingArt {
  const b = asBody(raw);
  return {
    image: has(b, 'image') ? parseListingImage(b.image) : current.image,
    seo_title: has(b, 'seo_title') ? seoLine(b.seo_title, SEO_TITLE_MAX, 'seo_title') : current.seo_title,
    seo_description: has(b, 'seo_description') ? seoLine(b.seo_description, SEO_DESCRIPTION_MAX, 'seo_description') : current.seo_description,
  };
}

/** A newly chosen library picture must be a live image of this workspace. */
export async function checkListingImage(tx: TenantTransaction, accountId: string, image: string | null): Promise<void> {
  const mediaId = image ? mediaIdOf(image) : null;
  if (!mediaId) return;
  const [found] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM media_objects
    WHERE account_id=${accountId}::uuid AND id=${mediaId}::uuid AND deleted_at IS NULL AND content_type LIKE 'image/%'`;
  if (!found) throw new CatalogueError('invalid', 'image', 'media');
}

/** Where the dashboard shows each picture from, by its stored value. */
export async function listingImageUrls(tx: TenantTransaction, accountId: string, images: Array<string | null>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const byId = new Map<string, string>();
  for (const image of images) {
    if (!image) continue;
    const id = mediaIdOf(image);
    if (id) byId.set(id.toLowerCase(), image); else out.set(image, image);
  }
  if (byId.size) {
    const rows = await tx.$queryRaw<{ id: string; bucket: string; object_key: string }[]>`SELECT id::text AS id, bucket, object_key FROM media_objects
      WHERE account_id=${accountId}::uuid AND id = ANY(${[...byId.keys()]}::uuid[]) AND deleted_at IS NULL`;
    for (const r of rows) out.set(byId.get(r.id)!, mediaObjectUrl(r.bucket, r.object_key));
  }
  return out;
}

/**
 * For the public media route: `[id]` when a published collection or a live
 * category of this workspace shows that library picture, else nothing.
 */
export async function catalogueMediaIds(tx: TenantTransaction, accountId: string, id: string): Promise<string[]> {
  if (!isId(id)) return [];
  const ref = `media:${id.toLowerCase()}`;
  const [row] = await tx.$queryRaw<{ used: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM shop_collections WHERE account_id=${accountId}::uuid AND published AND image=${ref})
    OR EXISTS (SELECT 1 FROM shop_categories WHERE account_id=${accountId}::uuid AND archived_at IS NULL AND image=${ref}) AS used`;
  return row?.used ? [id.toLowerCase()] : [];
}

/** The ids of a reorder body: each once, at most MAX_REORDER. */
export function parseOrder(raw: unknown): string[] {
  const ids = asBody(raw).ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_REORDER || !ids.every(isId)) throw new CatalogueError('invalid', 'ids');
  const out = (ids as string[]).map((id) => id.toLowerCase());
  if (new Set(out).size !== out.length) throw new CatalogueError('invalid', 'ids');
  return out;
}

/** Put categories or collections in the given order (admins): each one's position is its place among the ids. */
export async function reorderListings(tx: TenantTransaction, accountId: string, userId: string, kind: 'category' | 'collection', raw: unknown): Promise<void> {
  const ids = parseOrder(raw);
  // Two fixed statements: the table is never taken from input. RLS hides the rows from a non-admin, so fewer rows is a refusal.
  const changed = kind === 'category'
    ? await tx.$executeRaw`UPDATE shop_categories c SET position=(o.n - 1)::int FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS o(id, n)
        WHERE c.account_id=${accountId}::uuid AND c.id=o.id`
    : await tx.$executeRaw`UPDATE shop_collections c SET position=(o.n - 1)::int FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS o(id, n)
        WHERE c.account_id=${accountId}::uuid AND c.id=o.id`;
  if (changed !== ids.length) throw new CatalogueError('not_found');
  await auditCatalogue(tx, accountId, userId, kind === 'category' ? 'commerce.categories_ordered' : 'commerce.collections_ordered', 'order', { count: ids.length });
}
