/**
 * The shop's articles as a visitor reads them (/s/<handle>/blog): only posts whose moment has come, through the shop's data cache.
 * Each cached key also carries the current cache-time step, so a planned post shows within SHOP_CACHE_SECONDS of its moment: the data
 * cache alone would still answer the first visitor after a quiet hour with what it last read.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { loadPublicShopTx, withPublicShopData, type PublicShop } from './public-shop';
import { SHOP_CACHE_SECONDS } from './shop-cache';
import { shopImageUrl, themeImageUrl } from './shop-images';
import { isShopSlug } from './shop-paths';
import { loadProductsInOrder, toPublicProduct, type PublicProduct } from './shop-products';
import { isUuid } from './store-settings';

export const POSTS_PAGE_SIZE = 12;
const MORE_POSTS = 3;

export interface PublicPostCard {
  slug: string; title: string; excerpt: string | null; image: string | null; imageAlt: string | null; author: string | null; publishedAt: string;
}
export interface PublicPost extends PublicPostCard {
  body: string; tags: string[]; updatedAt: string; seoTitle: string | null; seoDescription: string | null;
  /** The stored picture ref, for the listing metadata. */
  imageRef: string | null;
}
export interface ShopPostsPage { shop: PublicShop; posts: PublicPostCard[]; next: string | null }
export interface ShopPostPage { shop: PublicShop; post: PublicPost; products: PublicProduct[]; more: PublicPostCard[] }

export interface PostCursor { at: string; id: string }

export const encodePostCursor = (c: PostCursor): string => Buffer.from(JSON.stringify([c.at, c.id]), 'utf8').toString('base64url');

/** The cursor a visitor sent back, or null (not one this server made: the first page). */
export function decodePostCursor(value: unknown): PostCursor | null {
  if (typeof value !== 'string' || !value || value.length > 200) return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown[];
    if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) || !Number.isFinite(Date.parse(at)) || !isUuid(id)) return null;
    return { at, id };
  } catch {
    return null;
  }
}

/** ?tag= as a stored tag could be written; anything else is no filter. */
export function postTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return tag && tag.length <= 40 ? tag : null;
}

interface CardRow { id: string; slug: string; title: string; excerpt: string | null; image: string | null; image_alt: string | null; author: string | null; published_at: Date }

const card = (handle: string, r: CardRow): PublicPostCard => ({
  slug: r.slug, title: r.title, excerpt: r.excerpt, image: themeImageUrl(handle, r.image), imageAlt: r.image_alt, author: r.author,
  publishedAt: r.published_at.toISOString(),
});

async function postsTx(tx: TenantTransaction, accountId: string, handle: string, after: PostCursor | null, tag: string | null, _step: number): Promise<ShopPostsPage | null> {
  const shop = await loadPublicShopTx(tx, accountId);
  if (!shop) return null;
  const rows = await tx.$queryRaw<CardRow[]>`SELECT id::text AS id, slug, title, excerpt, image, image_alt, author, published_at FROM shop_posts
    WHERE account_id=${accountId}::uuid AND published_at <= now()
      AND (${tag}::text IS NULL OR ${tag}::text = ANY(tags))
      AND (${after?.at ?? null}::timestamptz IS NULL OR (published_at, id) < (${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid))
    ORDER BY published_at DESC, id DESC LIMIT ${POSTS_PAGE_SIZE + 1}`;
  const shown = rows.slice(0, POSTS_PAGE_SIZE);
  const last = shown.at(-1);
  return {
    shop, posts: shown.map((r) => card(handle, r)),
    next: rows.length > POSTS_PAGE_SIZE && last ? encodePostCursor({ at: last.published_at.toISOString(), id: last.id }) : null,
  };
}

async function postPageTx(tx: TenantTransaction, accountId: string, handle: string, slug: string, _step: number): Promise<ShopPostPage | null> {
  const [row] = await tx.$queryRaw<(CardRow & { body: string; tags: string[]; product_ids: string[]; updated_at: Date; seo_title: string | null; seo_description: string | null })[]>`
    SELECT id::text AS id, slug, title, excerpt, image, image_alt, author, published_at, body, tags, product_ids::text[] AS product_ids,
      updated_at, seo_title, seo_description
    FROM shop_posts WHERE account_id=${accountId}::uuid AND slug=${slug} AND published_at <= now()`;
  if (!row) return null;
  const shop = await loadPublicShopTx(tx, accountId);
  if (!shop) return null;
  const products = (await loadProductsInOrder(tx, accountId, row.product_ids, (image) => shopImageUrl(handle, image.id))).map(toPublicProduct);
  const more = await tx.$queryRaw<CardRow[]>`SELECT id::text AS id, slug, title, excerpt, image, image_alt, author, published_at FROM shop_posts
    WHERE account_id=${accountId}::uuid AND published_at <= now() AND id<>${row.id}::uuid
    ORDER BY published_at DESC, id DESC LIMIT ${MORE_POSTS}`;
  return {
    shop, products, more: more.map((r) => card(handle, r)),
    post: {
      ...card(handle, row), body: row.body, tags: row.tags, updatedAt: row.updated_at.toISOString(),
      seoTitle: row.seo_title, seoDescription: row.seo_description, imageRef: row.image,
    },
  };
}

const step = () => Math.floor(Date.now() / (SHOP_CACHE_SECONDS * 1000));

/** The blog's list: 12 a page, the latest first, with a keyset cursor (?after=) and one tag (?tag=). */
export function loadShopPosts(handle: string, query: { after?: unknown; tag?: unknown } = {}): Promise<ShopPostsPage | null> {
  return withPublicShopData(handle, 'posts', postsTx, decodePostCursor(query.after), postTag(query.tag), step());
}

export async function loadShopPost(handle: string, slug: string): Promise<ShopPostPage | null> {
  return isShopSlug(slug) ? withPublicShopData(handle, 'post', postPageTx, slug, step()) : null;
}

/** The library picture of a live post, for the media route: [the id] when one shows it, else []. */
export async function postMediaIds(tx: TenantTransaction, accountId: string, mediaId: string): Promise<string[]> {
  if (!isUuid(mediaId)) return [];
  const id = mediaId.toLowerCase();
  const rows = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM shop_posts
    WHERE account_id=${accountId}::uuid AND image=${`media:${id}`} AND published_at <= now() LIMIT 1`;
  return rows.length ? [id] : [];
}

/** The blog's addresses for the sitemap: the list and every live post. None when there is no live post. */
export async function postSitemapEntries(tx: TenantTransaction, accountId: string, handle: string): Promise<Array<{ path: string; lastModified?: string }>> {
  const rows = await tx.$queryRaw<{ slug: string; updated_at: Date }[]>`SELECT slug, updated_at FROM shop_posts
    WHERE account_id=${accountId}::uuid AND published_at <= now() ORDER BY published_at DESC, id LIMIT 500`;
  if (!rows.length) return [];
  return [{ path: `/s/${handle}/blog` }, ...rows.map((r) => ({ path: `/s/${handle}/blog/${r.slug}`, lastModified: r.updated_at.toISOString() }))];
}
