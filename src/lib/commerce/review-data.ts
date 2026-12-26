/**
 * Store plan Phase 3, package 4: reading and moderating product reviews.
 *
 * - Admin list and moderation run with the caller's live session (app role, RLS):
 *   agents read, admins publish or hide (the column grant lets the app role change
 *   only status, moderated_by and moderated_at). Audit rows carry ids and the new
 *   status only.
 * - The public shop reads through its worker transaction and gets published
 *   reviews only: stars, text, the first-name initial and the date. A phone number,
 *   a full name or a contact id never leaves the database for the public.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { SELLABLE } from './catalogue/collections';
import { likeContains } from './shop-insights-rules';
import { PUBLIC_REVIEW_LIMIT, type RatingSummary, type ReviewStatus } from './reviews';
import { auditStoreChange, isUuid, StoreError } from './store-settings';

// ---------------------------------------------------------------------------
// Public shop

export interface PublicReview { rating: number; body: string | null; reviewer: string | null; date: string; /** The shop's public answer. */ reply?: string;
  /** Added from a file by the shop: no order here stands behind it, and the shop page says so. */ imported?: true }
export interface ProductReviews { summary: RatingSummary | null; latest: PublicReview[];
  /** Only when some are imported: the rating of the others, which is what search engines are told. */ fromOrders?: RatingSummary | null }

/** Average and count of the published reviews of these products: one grouped query for any number of products. */
export async function loadRatingSummaries(tx: TenantTransaction, accountId: string, productIds: string[]): Promise<Map<string, RatingSummary>> {
  const out = new Map<string, RatingSummary>();
  if (!productIds.length) return out;
  const rows = await tx.$queryRaw<{ product_id: string; n: number; avg: number }[]>`
    SELECT product_id::text AS product_id, count(*)::int AS n, avg(rating)::float8 AS avg FROM shop_reviews
    WHERE account_id=${accountId}::uuid AND status='published' AND product_id = ANY(${productIds}::uuid[]) GROUP BY product_id`;
  for (const r of rows) out.set(r.product_id, { average: Math.round(r.avg * 10) / 10, count: r.n });
  return out;
}

interface PublicRow { rating: number; body: string | null; reviewer_initial: string | null; created_at: Date; reply: string | null; imported: boolean }
const toPublic = (r: PublicRow): PublicReview => ({
  rating: r.rating, body: r.body, reviewer: r.reviewer_initial, date: r.created_at.toISOString(), ...(r.reply && { reply: r.reply }), ...(r.imported && { imported: true as const }),
});

/** One product's rating summary and its latest published reviews. */
export async function loadProductReviews(tx: TenantTransaction, accountId: string, productId: string): Promise<ProductReviews> {
  const summary = (await loadRatingSummaries(tx, accountId, [productId])).get(productId) ?? null;
  const rows = summary ? await tx.$queryRaw<(PublicRow & { own: number; own_avg: number | null })[]>`
    SELECT rating::int AS rating, body, reviewer_initial, created_at, reply, source='import' AS imported,
      (count(*) FILTER (WHERE source='order') OVER ())::int AS own, (avg(rating) FILTER (WHERE source='order') OVER ())::float8 AS own_avg
    FROM shop_reviews
    WHERE account_id=${accountId}::uuid AND product_id=${productId}::uuid AND status='published'
    ORDER BY created_at DESC, id DESC LIMIT ${PUBLIC_REVIEW_LIMIT}` : [];
  const [first] = rows;
  return { summary, latest: rows.map(toPublic), ...(summary && first && first.own < summary.count && {
    fromOrders: first.own_avg === null ? null : { average: Math.round(first.own_avg * 10) / 10, count: first.own } }) };
}

/** A published review beside the product it is about. `address`: the last part of that product's page. */
export interface ShopReview extends PublicReview { product: { name: string; address: string } }
export interface ShopReviews { summary: RatingSummary | null; latest: ShopReview[]; /** The average counts reviews the shop imported. */ someImported?: true }
/** `best`: five and then four stars, with words. A category counts with its sub-categories. Left out, the whole shop. */
export interface ReviewScope { best: boolean; categoryId?: string; productIds?: string[] }

/** The most reviews a section or block shows. */
const SHOP_REVIEW_LIMIT = 12;

/** The shop's published reviews of products buyers can open now, with the average and the number of all of them in that scope. */
export async function loadShopReviews(tx: TenantTransaction, accountId: string, { best, categoryId, productIds }: ReviewScope): Promise<ShopReviews> {
  if (productIds && !productIds.length) return { summary: null, latest: [] };
  const inCategory = categoryId ? Prisma.sql`AND (p.category_id=${categoryId}::uuid
    OR p.category_id IN (SELECT c.id FROM shop_categories c WHERE c.account_id=p.account_id AND c.parent_id=${categoryId}::uuid))` : Prisma.empty;
  const ofProducts = productIds ? Prisma.sql`AND r.product_id = ANY(${productIds}::uuid[])` : Prisma.empty;
  const scope = Prisma.sql`FROM shop_reviews r JOIN shop_products p ON p.account_id=r.account_id AND p.id=r.product_id
    WHERE r.account_id=${accountId}::uuid AND r.status='published' AND ${SELLABLE} ${inCategory} ${ofProducts}`;
  const [all] = await tx.$queryRaw<{ n: number; avg: number | null; imported: boolean | null }[]>(Prisma.sql`SELECT count(*)::int AS n, avg(r.rating)::float8 AS avg, bool_or(r.source='import') AS imported ${scope}`);
  if (!all?.n) return { summary: null, latest: [] };
  const rows = await tx.$queryRaw<(PublicRow & { name: string; address: string })[]>(Prisma.sql`
    SELECT r.rating::int AS rating, r.body, r.reviewer_initial, r.created_at, r.reply, r.source='import' AS imported, p.name, COALESCE(p.slug, p.id::text) AS address ${scope}
    ${best ? Prisma.sql`AND r.rating >= 4 AND r.body IS NOT NULL ORDER BY r.rating DESC, r.created_at DESC, r.id DESC` : Prisma.sql`ORDER BY r.created_at DESC, r.id DESC`}
    LIMIT ${SHOP_REVIEW_LIMIT}`);
  return {
    summary: { average: Math.round((all.avg ?? 0) * 10) / 10, count: all.n },
    latest: rows.map((r) => ({ ...toPublic(r), product: { name: r.name, address: r.address } })),
    ...(all.imported && { someImported: true as const }),
  };
}

// ---------------------------------------------------------------------------
// Admin

export interface ReviewView {
  id: string;
  rating: number;
  body: string | null;
  status: ReviewStatus;
  product_id: string;
  product_name: string;
  reviewer: string | null;
  created_at: string;
  /** The shop's public answer; left out when there is none. */
  reply?: string;
  /** Came from a file, not from a buyer's answer to our request. */
  imported?: true;
}

export const REVIEW_PAGE_SIZE = 50;

interface ReviewRow { id: string; rating: number; body: string | null; status: ReviewStatus; product_id: string; product_name: string;
  reviewer_initial: string | null; created_at: Date; reply?: string | null; imported: boolean }

const toView = (r: ReviewRow): ReviewView => ({
  id: r.id, rating: r.rating, body: r.body, status: r.status, product_id: r.product_id, product_name: r.product_name,
  reviewer: r.reviewer_initial, created_at: r.created_at.toISOString(), ...(r.reply && { reply: r.reply }), ...(r.imported && { imported: true as const }),
});

/** A paging cursor is "<created_at ISO>|<id>" of the last row seen. */
export function parseReviewCursor(value: unknown): { at: Date; id: string } | null {
  if (typeof value !== 'string' || value.length > 80) return null;
  const [iso, id] = value.split('|');
  const at = new Date(iso ?? '');
  return Number.isNaN(at.getTime()) || !isUuid(id) ? null : { at, id: id.toLowerCase() };
}

export interface ReviewFilter {
  status: ReviewStatus | null;
  before: { at: Date; id: string } | null;
  /** Words looked for in the review, the answer and the product's name. */
  q?: string | null;
  rating?: number | null;
  productId?: string | null;
}

/** `products`: those that have a review, for the product filter (on the first page only). */
export async function listReviews(ctx: TenantContext, filter: ReviewFilter):
  Promise<{ reviews: ReviewView[]; next: string | null; products?: Array<{ id: string; name: string }> }> {
  const { status, before } = filter;
  const like = filter.q ? likeContains(filter.q) : null, rating = filter.rating ?? null, productId = filter.productId ?? null;
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<ReviewRow[]>`
      SELECT r.id::text AS id, r.rating::int AS rating, r.body, r.status, r.product_id::text AS product_id, p.name AS product_name,
        r.reviewer_initial, r.created_at, r.reply, r.source='import' AS imported
      FROM shop_reviews r JOIN shop_products p ON p.account_id=r.account_id AND p.id=r.product_id
      WHERE r.account_id=${ctx.accountId}::uuid AND (${status}::text IS NULL OR r.status=${status})
        AND (${rating}::int IS NULL OR r.rating=${rating}::int) AND (${productId}::uuid IS NULL OR r.product_id=${productId}::uuid)
        AND (${like}::text IS NULL OR COALESCE(r.body, '') ILIKE ${like} ESCAPE '\\' OR COALESCE(r.reply, '') ILIKE ${like} ESCAPE '\\'
          OR p.name ILIKE ${like} ESCAPE '\\')
        AND (${before?.at ?? null}::timestamptz IS NULL OR (r.created_at, r.id) < (${before?.at ?? null}::timestamptz, ${before?.id ?? null}::uuid))
      ORDER BY r.created_at DESC, r.id DESC LIMIT ${REVIEW_PAGE_SIZE + 1}`;
    const page = rows.slice(0, REVIEW_PAGE_SIZE);
    const last = page[page.length - 1];
    const products = before ? undefined : await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT p.id::text AS id, p.name FROM shop_products p WHERE p.account_id=${ctx.accountId}::uuid
        AND EXISTS (SELECT 1 FROM shop_reviews r WHERE r.account_id=p.account_id AND r.product_id=p.id) ORDER BY lower(p.name), p.id LIMIT 500`;
    return { reviews: page.map(toView), next: rows.length > REVIEW_PAGE_SIZE && last ? `${last.created_at.toISOString()}|${last.id}` : null,
      ...(products && { products }) };
  });
}

/** Publish or hide a review (admins). 404 when it is not in this workspace; agents are refused by the database. */
export async function moderateReview(ctx: TenantContext & { userId: string }, id: string, status: unknown): Promise<ReviewView> {
  if (!isUuid(id)) throw new StoreError('not_found');
  if (status !== 'published' && status !== 'hidden') throw new StoreError('invalid', { field: 'status' });
  return withTenant(ctx, async (tx) => {
    const changed = await tx.$executeRaw`UPDATE shop_reviews SET status=${status}, moderated_by=${ctx.userId}::uuid, moderated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    if (!changed) throw new StoreError('not_found');
    await auditStoreChange(tx, ctx, 'commerce.review_moderated', id, { status });
    const [row] = await tx.$queryRaw<ReviewRow[]>`
      SELECT r.id::text AS id, r.rating::int AS rating, r.body, r.status, r.product_id::text AS product_id, p.name AS product_name,
        r.reviewer_initial, r.created_at, r.reply, r.source='import' AS imported
      FROM shop_reviews r JOIN shop_products p ON p.account_id=r.account_id AND p.id=r.product_id
      WHERE r.account_id=${ctx.accountId}::uuid AND r.id=${id}::uuid`;
    return toView(row);
  });
}

export const REVIEW_REPLY_MAX = 1000;

/** The answer as it is stored: trimmed, without control characters other than line breaks; empty takes it away. */
export function parseReviewReply(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new StoreError('invalid', { field: 'reply' });
  const text = value.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]/gu, ' ').trim();
  if (text.length > REVIEW_REPLY_MAX) throw new StoreError('invalid', { field: 'reply' });
  return text || null;
}

/** Answer a review in public, change the answer or take it away (admins). 404 when it is not in this workspace. */
export async function replyReview(ctx: TenantContext & { userId: string }, id: string, value: unknown): Promise<ReviewView> {
  if (!isUuid(id)) throw new StoreError('not_found');
  const reply = parseReviewReply(value);
  return withTenant(ctx, async (tx) => {
    const changed = await tx.$executeRaw`UPDATE shop_reviews SET reply=${reply}, replied_at=CASE WHEN ${reply}::text IS NULL THEN NULL ELSE now() END
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    if (!changed) throw new StoreError('not_found');
    // The words themselves are not logged.
    await auditStoreChange(tx, ctx, 'commerce.review_replied', id, { removed: reply === null });
    const [row] = await tx.$queryRaw<ReviewRow[]>`
      SELECT r.id::text AS id, r.rating::int AS rating, r.body, r.status, r.product_id::text AS product_id, p.name AS product_name,
        r.reviewer_initial, r.created_at, r.reply, r.source='import' AS imported
      FROM shop_reviews r JOIN shop_products p ON p.account_id=r.account_id AND p.id=r.product_id
      WHERE r.account_id=${ctx.accountId}::uuid AND r.id=${id}::uuid`;
    return toView(row);
  });
}
