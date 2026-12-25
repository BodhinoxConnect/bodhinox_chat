/**
 * The shop's own articles (/blog): an admin writes them, agents read. The body is marked text, cleaned as a section's longer texts are
 * and drawn by the same RichText. published_at alone says where a post stands: none is a draft, a later moment is planned, a moment that
 * has come is live. A save names the version it was made from, so two admins never overwrite each other. At most 500 posts.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import { revalidateShop } from './shop-cache';
import { firstFreeSlug, isShopSlug, slugBase, slugCandidate } from './shop-paths';
import { paragraphs, parseMoment } from './shop-sections';
import { mediaIdOf, parseImageRef, plainText, ShopThemeError } from './shop-templates';
import { auditStoreChange, isUuid, StoreError } from './store-settings';

export const POSTS_LIMIT = 500;
export const POST_BOUNDS = { title: 160, excerpt: 400, body: 30_000, imageAlt: 200, author: 80, tag: 40, tags: 10, products: 12, seoTitle: 70, seoDescription: 160 } as const;

export type PostStatus = 'draft' | 'scheduled' | 'published';
export type PostPublish = 'draft' | 'now' | 'at';

export interface PostInput {
  title: string;
  /** Left out: made from the title. */
  slug: string | null;
  excerpt: string | null;
  body: string;
  image: string | null;
  imageAlt: string | null;
  author: string | null;
  tags: string[];
  productIds: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  publish: PostPublish;
  /** The moment, when publish is 'at'. */
  publishAt: string | null;
}

export interface PostListItem { id: string; slug: string; title: string; status: PostStatus; publishedAt: string | null; updatedAt: string }

export interface PostView extends Omit<PostInput, 'slug' | 'publish' | 'publishAt'> {
  id: string;
  slug: string;
  status: PostStatus;
  publishedAt: string | null;
  version: number;
  /** A signed-in address of the picture, for the editor. */
  imageUrl: string | null;
  /** The linked products that still exist, in order. */
  products: Array<{ id: string; name: string }>;
}

type Staff = TenantContext & { userId: string };

/** One field read with the design's own checks; their refusal names the field as the API's. */
function field<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ShopThemeError) throw new StoreError('invalid', { field: name });
    throw error;
  }
}

/** The body of a create or a save. */
export function parsePostInput(body: unknown): PostInput {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const line = (name: keyof typeof POST_BOUNDS & string) => field(name, () => plainText(b[name], POST_BOUNDS[name], name));
  const title = line('title');
  if (!title) throw new StoreError('invalid', { field: 'title' });
  let slug: string | null = null;
  if (b.slug !== undefined && b.slug !== null && b.slug !== '') {
    slug = typeof b.slug === 'string' ? b.slug.trim().toLowerCase() : '';
    if (!isShopSlug(slug)) throw new StoreError('invalid', { field: 'slug' });
  }
  const list = (name: 'tags' | 'productIds', max: number): unknown[] => {
    const value = b[name] ?? [];
    if (!Array.isArray(value) || value.length > max) throw new StoreError('invalid', { field: name });
    return value;
  };
  const tags: string[] = [];
  for (const raw of list('tags', POST_BOUNDS.tags)) {
    const tag = field('tags', () => plainText(raw, POST_BOUNDS.tag, 'tags'));
    if (tag && !tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  }
  const productIds = [...new Set(list('productIds', POST_BOUNDS.products).map((id) => {
    if (!isUuid(id)) throw new StoreError('invalid', { field: 'productIds' });
    return id.toLowerCase();
  }))];
  const publish = b.publish ?? 'draft';
  if (publish !== 'draft' && publish !== 'now' && publish !== 'at') throw new StoreError('invalid', { field: 'publish' });
  const publishAt = publish === 'at' ? field('publishAt', () => parseMoment(b.publishAt, 'publishAt')) : null;
  if (publish === 'at' && !publishAt) throw new StoreError('invalid', { field: 'publishAt' });
  return {
    title, slug,
    excerpt: line('excerpt'),
    body: field('body', () => paragraphs(b.body, POST_BOUNDS.body, 'body')) ?? '',
    image: field('image', () => parseImageRef(b.image, 'image')),
    imageAlt: line('imageAlt'),
    author: line('author'),
    tags, productIds,
    seoTitle: line('seoTitle'),
    seoDescription: line('seoDescription'),
    publish, publishAt,
  };
}

/** One writer of a workspace's posts at a time: the 500 count and the slug are read and written under it. */
async function lockPosts(tx: TenantTransaction, accountId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`shop-posts:${accountId}`}, 0))`;
}

/** The address a save gives the post: the seller's own when free, else the first free one the title gives. */
async function postSlug(tx: TenantTransaction, accountId: string, id: string, input: PostInput): Promise<string> {
  const base = slugBase(input.title, id);
  const candidates = input.slug ? [input.slug] : Array.from({ length: 50 }, (_, i) => slugCandidate(base, i + 1));
  const taken = new Set((await tx.$queryRaw<{ slug: string }[]>`SELECT slug FROM shop_posts
    WHERE account_id=${accountId}::uuid AND slug = ANY(${candidates}::text[]) AND id<>${id}::uuid`).map((r) => r.slug));
  const free = input.slug ? (taken.has(input.slug) ? null : input.slug) : firstFreeSlug(base, taken);
  if (free) return free;
  if (input.slug) throw new StoreError('invalid', { field: 'slug' });
  // Fifty posts of one title: the id fragment makes it unique.
  return `${base.slice(0, 51).replace(/-+$/, '')}-${id.slice(0, 8)}`;
}

/** The library picture and the linked products have to be this workspace's own. */
async function checkRefs(tx: TenantTransaction, accountId: string, input: PostInput, keptImage: string | null): Promise<void> {
  const mediaId = input.image !== keptImage ? mediaIdOf(input.image) : null;
  if (mediaId) {
    const [found] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM media_objects
      WHERE account_id=${accountId}::uuid AND id=${mediaId}::uuid AND deleted_at IS NULL AND content_type LIKE 'image/%'`;
    if (!found) throw new StoreError('invalid', { field: 'image' });
  }
  if (input.productIds.length) {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM shop_products
      WHERE account_id=${accountId}::uuid AND id = ANY(${input.productIds}::uuid[])`;
    if (row?.n !== input.productIds.length) throw new StoreError('invalid', { field: 'productIds' });
  }
}

interface Row {
  id: string; slug: string; title: string; excerpt: string | null; body: string; image: string | null; image_alt: string | null;
  author: string | null; tags: string[]; product_ids: string[]; published_at: Date | null; seo_title: string | null;
  seo_description: string | null; version: number; status: PostStatus;
}

async function postTx(tx: TenantTransaction, accountId: string, id: string): Promise<PostView | null> {
  const [row] = await tx.$queryRaw<Row[]>`SELECT id::text AS id, slug, title, excerpt, body, image, image_alt, author, tags,
      product_ids::text[] AS product_ids, published_at, seo_title, seo_description, version,
      CASE WHEN published_at IS NULL THEN 'draft' WHEN published_at > now() THEN 'scheduled' ELSE 'published' END AS status
    FROM shop_posts WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  if (!row) return null;
  const mediaId = mediaIdOf(row.image);
  const [media] = mediaId ? await tx.$queryRaw<{ bucket: string; object_key: string }[]>`SELECT bucket, object_key FROM media_objects
    WHERE account_id=${accountId}::uuid AND id=${mediaId}::uuid AND deleted_at IS NULL` : [];
  const names = row.product_ids.length ? await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM shop_products
    WHERE account_id=${accountId}::uuid AND id = ANY(${row.product_ids}::uuid[])` : [];
  const products = row.product_ids.flatMap((pid) => names.find((p) => p.id === pid) ?? []);
  return {
    id: row.id, slug: row.slug, title: row.title, excerpt: row.excerpt, body: row.body, image: row.image, imageAlt: row.image_alt,
    imageUrl: media ? mediaObjectUrl(media.bucket, media.object_key) : mediaId ? null : row.image,
    author: row.author, tags: row.tags, productIds: products.map((p) => p.id), products,
    seoTitle: row.seo_title, seoDescription: row.seo_description,
    status: row.status, publishedAt: row.published_at?.toISOString() ?? null, version: row.version,
  };
}

/** Every post of the shop (there are at most 500), the latest changed first; the page searches and filters them itself. */
export async function listPosts(ctx: TenantContext): Promise<{ posts: PostListItem[]; handle: string }> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    const rows = await tx.$queryRaw<{ id: string; slug: string; title: string; status: PostStatus; published_at: Date | null; updated_at: Date }[]>`
      SELECT id::text AS id, slug, title, published_at, updated_at,
        CASE WHEN published_at IS NULL THEN 'draft' WHEN published_at > now() THEN 'scheduled' ELSE 'published' END AS status
      FROM shop_posts WHERE account_id=${ctx.accountId}::uuid ORDER BY updated_at DESC, id LIMIT ${POSTS_LIMIT}`;
    const [shop] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${ctx.accountId}::uuid`;
    return {
      handle: shop?.handle ?? '',
      posts: rows.map((r) => ({ id: r.id, slug: r.slug, title: r.title, status: r.status, publishedAt: r.published_at?.toISOString() ?? null, updatedAt: r.updated_at.toISOString() })),
    };
  });
}

export async function getPost(ctx: TenantContext, id: string): Promise<PostView> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    const post = await postTx(tx, ctx.accountId, id);
    if (!post) throw new StoreError('not_found');
    return post;
  });
}

// Moments are kept to the millisecond, so the public list's cursor names a post's moment exactly. "now" leaves a live post its date.

export async function createPost(ctx: Staff, input: PostInput): Promise<PostView> {
  const post = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    await lockPosts(tx, ctx.accountId);
    const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM shop_posts WHERE account_id=${ctx.accountId}::uuid`;
    if ((count?.n ?? 0) >= POSTS_LIMIT) throw new StoreError('invalid', { field: 'limit' });
    await checkRefs(tx, ctx.accountId, input, null);
    const id = crypto.randomUUID();
    const slug = await postSlug(tx, ctx.accountId, id, input);
    await tx.$executeRaw`INSERT INTO shop_posts(id, account_id, slug, title, excerpt, body, image, image_alt, author, tags, product_ids,
        published_at, seo_title, seo_description, created_by)
      VALUES(${id}::uuid, ${ctx.accountId}::uuid, ${slug}, ${input.title}, ${input.excerpt}, ${input.body}, ${input.image}, ${input.imageAlt},
        ${input.author}, ${input.tags}::text[], ${input.productIds}::uuid[],
        CASE ${input.publish}::text WHEN 'draft' THEN NULL WHEN 'at' THEN ${input.publishAt}::timestamptz ELSE date_trunc('milliseconds', now()) END,
        ${input.seoTitle}, ${input.seoDescription}, ${ctx.userId}::uuid)`;
    await auditStoreChange(tx, ctx, 'commerce.shop_post_created', id, { publish: input.publish });
    return (await postTx(tx, ctx.accountId, id))!;
  });
  if (post.publishedAt) revalidateShop(ctx.accountId);
  return post;
}

export async function savePost(ctx: Staff, id: string, input: PostInput, version: unknown): Promise<PostView> {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new StoreError('invalid', { field: 'version' });
  const { post, was } = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    await lockPosts(tx, ctx.accountId);
    const [current] = await tx.$queryRaw<{ image: string | null; version: number; published_at: Date | null }[]>`
      SELECT image, version, published_at FROM shop_posts WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    if (!current) throw new StoreError('not_found');
    if (current.version !== version) throw new StoreError('conflict');
    await checkRefs(tx, ctx.accountId, input, current.image);
    const slug = await postSlug(tx, ctx.accountId, id, input);
    const changed = await tx.$executeRaw`UPDATE shop_posts SET slug=${slug}, title=${input.title}, excerpt=${input.excerpt}, body=${input.body},
        image=${input.image}, image_alt=${input.imageAlt}, author=${input.author}, tags=${input.tags}::text[], product_ids=${input.productIds}::uuid[],
        published_at=CASE ${input.publish}::text WHEN 'draft' THEN NULL WHEN 'at' THEN ${input.publishAt}::timestamptz
          ELSE CASE WHEN published_at <= now() THEN published_at ELSE date_trunc('milliseconds', now()) END END,
        seo_title=${input.seoTitle}, seo_description=${input.seoDescription}, version=version+1
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND version=${version}`;
    if (!changed) throw new StoreError('conflict');
    await auditStoreChange(tx, ctx, 'commerce.shop_post_updated', id, { publish: input.publish });
    return { post: (await postTx(tx, ctx.accountId, id))!, was: current.published_at };
  });
  if (was || post.publishedAt) revalidateShop(ctx.accountId);
  return post;
}

export async function deletePost(ctx: Staff, id: string): Promise<void> {
  const [removed] = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    const rows = await tx.$queryRaw<{ published_at: Date | null }[]>`DELETE FROM shop_posts
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid RETURNING published_at`;
    if (rows.length) await auditStoreChange(tx, ctx, 'commerce.shop_post_deleted', id);
    return rows;
  });
  if (!removed) throw new StoreError('not_found');
  if (removed.published_at) revalidateShop(ctx.accountId);
}
