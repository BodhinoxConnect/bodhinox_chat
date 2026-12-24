/**
 * The public shop's list of collections (/s/<handle>/collections): every published one in the owner's order, with its picture
 * (its own, else its first product's) and how many products it sells now. Read through the shop's gate and data cache.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { loadPublicShopTx, withPublicShopData, type PublicShop } from '../public-shop';
import { shopImageUrl, themeImageUrl } from '../shop-images';
import { loadProductsInOrder } from '../shop-products';
import { readStoredRules, type CollectionKind, type CollectionMatch, type CollectionSort } from './collection-rules';
import { collectionProductPage, MAX_COLLECTIONS } from './collections';

export interface CollectionCard { slug: string; title: string; image: string | null; count: number }
export interface ShopCollectionsPage { shop: PublicShop; collections: CollectionCard[] }

async function directoryTx(tx: TenantTransaction, accountId: string, handle: string): Promise<ShopCollectionsPage | null> {
  const shop = await loadPublicShopTx(tx, accountId);
  if (!shop) return null;
  const rows = await tx.$queryRaw<{ id: string; slug: string; title: string; kind: CollectionKind; rules: unknown; match: CollectionMatch;
    sort: CollectionSort; image: string | null }[]>`
    SELECT id::text AS id, slug, title, kind, rules, match, sort, image FROM shop_collections
    WHERE account_id=${accountId}::uuid AND published ORDER BY position, lower(title), id LIMIT ${MAX_COLLECTIONS}`;
  const found: Array<{ row: (typeof rows)[number]; first: string | null; count: number }> = [];
  for (const row of rows) {
    const page = await collectionProductPage(tx, accountId, { id: row.id, kind: row.kind, rules: readStoredRules(row.rules), match: row.match, sort: row.sort }, 0, 1);
    found.push({ row, first: page.ids[0] ?? null, count: page.total });
  }
  const borrowed = [...new Set(found.flatMap((f) => (!f.row.image && f.first ? [f.first] : [])))];
  const photos = new Map((await loadProductsInOrder(tx, accountId, borrowed, (image) => shopImageUrl(handle, image.id))).map((p) => [p.id, p.images[0] ?? null]));
  return {
    shop,
    collections: found.map(({ row, first, count }) => ({
      slug: row.slug, title: row.title, count,
      image: themeImageUrl(handle, row.image) ?? (first ? photos.get(first) ?? null : null),
    })),
  };
}

export const loadShopCollections = (handle: string): Promise<ShopCollectionsPage | null> => withPublicShopData(handle, 'collections', directoryTx);
