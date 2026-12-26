/**
 * Backlog 335: product reviews from a CSV file (behind REVIEW_TOOLS_ENABLED), for a shop that collected them elsewhere.
 *
 * Read from the file: the product (SKU or handle, looked up in this workspace only), stars, text, date and the first letter of
 * the name. Every other column (email, phone, order number) is dropped while reading: never stored, hashed or logged. Rows
 * arrive as 'pending' reviews without an order or a contact, marked 'import', which the public shop shows as such.
 *
 * The same row twice adds nothing: import_key is a hash of the stored values plus the row's number among equal rows of the
 * file, unique per workspace in the database, so two uploads at once cannot double a review either. Refusals carry the row, the
 * column and a code, never the cell. Runs as the calling admin on the app role: the table's policy lets it add nothing else.
 */
import { createHash, randomUUID } from 'node:crypto';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { asCatalogueError } from './catalogue/product-csv-import';
import { headerKey, parseCsv, unguardCell, type RowError } from './catalogue/product-csv';
import { CatalogueError, isId } from './catalogue/products';
import { cleanReviewBody, REVIEW_BODY_MAX, REVIEW_IMPORT_LIMITS, reviewerInitial } from './reviews';
import { auditStoreChange } from './store-settings';

type Column = 'sku' | 'handle' | 'stars' | 'text' | 'date' | 'name';
/** Header names, ours first, then those review apps commonly use. Any other column is ignored. */
const COLUMNS: Record<Column, readonly string[]> = {
  sku: ['sku', 'product_sku', 'variant_sku'],
  handle: ['handle', 'product_handle'],
  stars: ['stars', 'rating', 'review_rating', 'review_score'],
  text: ['text', 'body', 'review', 'review_body', 'review_text', 'review_content', 'content', 'comment'],
  date: ['date', 'review_date', 'created_at', 'created'],
  name: ['name', 'reviewer_name', 'author', 'reviewer', 'customer_name', 'nickname', 'display_name'],
};

export interface ReviewRow { row: number; sku: string; handle: string; rating: number; body: string | null; /** YYYY-MM-DD */ day: string; initial: string | null }

/** Only year first: 03/04/2026 means two different days. A time after it is ignored. Null for no such day, before 2000 or in the future. */
function reviewDay(value: string, now: Date): string | null {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/.exec(value);
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  // It may already be tomorrow where the shop is.
  if (at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d || y < 2000 || at.getTime() > now.getTime() + 86_400_000) return null;
  return at.toISOString().slice(0, 10);
}

/** The usable rows of a file and what is wrong with the others (row 1 is the header). Throws CatalogueError for a file that cannot be used. Pure. */
export function parseReviewCsv(csv: string, now = new Date()): { rows: ReviewRow[]; errors: RowError[] } {
  let records: string[][];
  try {
    records = parseCsv(csv);
  } catch (error) {
    throw asCatalogueError(error);
  }
  if (records.length < 2) throw new CatalogueError('csv_empty');
  if (records.length - 1 > REVIEW_IMPORT_LIMITS.rows) throw new CatalogueError('csv_too_many_rows');
  const header = records[0].map(headerKey);
  const at = (column: Column) => COLUMNS[column].map((name) => header.indexOf(name)).find((i) => i >= 0) ?? -1;
  const index = Object.fromEntries((Object.keys(COLUMNS) as Column[]).map((c) => [c, at(c)])) as Record<Column, number>;
  if ((index.sku < 0 && index.handle < 0) || index.stars < 0 || index.date < 0) throw new CatalogueError('invalid', 'columns');

  const rows: ReviewRow[] = [], errors: RowError[] = [];
  for (const [i, record] of records.slice(1).entries()) {
    const row = i + 2;
    // Half a character pair, which PostgreSQL refuses, goes too.
    const cell = (column: Column) => (index[column] < 0 ? '' : unguardCell((record[index[column]] ?? '').trim()).replace(/[\0\p{Cs}]/gu, ''));
    const bad: RowError[] = [];
    const sku = cell('sku'), handle = cell('handle').toLowerCase();
    if (!sku && !handle) bad.push({ row, field: 'product', code: 'required' });
    const stars = /^([1-5])(?:\.0+)?$/.exec(cell('stars'));
    if (!stars) bad.push({ row, field: 'stars', code: 'stars' });
    const day = reviewDay(cell('date'), now);
    if (!day) bad.push({ row, field: 'date', code: 'date' });
    const text = cell('text');
    if (text.includes('\uFFFD')) bad.push({ row, field: 'text', code: 'encoding' });
    else if (Array.from(text).length > REVIEW_BODY_MAX) bad.push({ row, field: 'text', code: 'too_long' });
    if (bad.length || !stars || !day) errors.push(...bad);
    else rows.push({ row, sku, handle, rating: Number(stars[1]), body: cleanReviewBody(text), day, initial: reviewerInitial(cell('name')) });
  }
  return { rows, errors };
}

export interface ReviewImportResult {
  /** The file's id, to publish its reviews; null when nothing was added. */
  import_id: string | null;
  added: number;
  /** Rows that were imported before. */
  duplicates: number;
  /** Rows left out; `errors` says why. */
  skipped: number;
  errors: RowError[];
}
type Admin = TenantContext & { userId: string };

/** SKU and handle to product id, inside this workspace. An archived product takes no reviews. */
async function productIds(tx: TenantTransaction, accountId: string, rows: ReviewRow[]) {
  const skus = [...new Set(rows.map((r) => r.sku).filter(Boolean))], handles = [...new Set(rows.map((r) => r.handle).filter(Boolean))];
  const bySku = await tx.$queryRaw<{ key: string; id: string }[]>`
    SELECT v.sku AS key, p.id::text AS id FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    WHERE v.account_id=${accountId}::uuid AND v.sku = ANY(${skus}::text[]) AND p.status<>'archived'`;
  const byHandle = await tx.$queryRaw<{ key: string; id: string }[]>`
    SELECT slug AS key, id::text AS id FROM shop_products
    WHERE account_id=${accountId}::uuid AND slug = ANY(${handles}::text[]) AND status<>'archived'`;
  return { sku: new Map(bySku.map((r) => [r.key, r.id])), handle: new Map(byHandle.map((r) => [r.key, r.id])) };
}

export async function importReviews(ctx: Admin, csv: string, now = new Date()): Promise<ReviewImportResult> {
  const { rows, errors } = parseReviewCsv(csv, now);
  return withTenant(ctx, async (tx) => {
    const products = await productIds(tx, ctx.accountId, rows);
    const importId = randomUUID(), seen = new Map<string, number>();
    const values = rows.flatMap((r) => {
      const product = products.sku.get(r.sku) ?? products.handle.get(r.handle);
      if (!product) {
        errors.push({ row: r.row, field: 'product', code: 'unknown_product' });
        return [];
      }
      const hash = createHash('sha256').update(JSON.stringify([product, r.rating, r.day, r.body, r.initial])).digest('hex');
      const nth = seen.get(hash) ?? 0;
      seen.set(hash, nth + 1);
      // Noon keeps the day in almost every time zone.
      const at = new Date(Math.min(Date.parse(`${r.day}T12:00:00Z`), now.getTime()));
      return [{ product_id: product, rating: r.rating, body: r.body, initial: r.initial, at: at.toISOString(), key: `${hash}:${nth}` }];
    });
    const added = values.length ? await tx.$executeRaw`
      INSERT INTO shop_reviews(account_id,product_id,rating,body,reviewer_initial,body_closed_at,created_at,source,import_key,import_id)
      SELECT ${ctx.accountId}::uuid, v.product_id, v.rating, v.body, v.initial, now(), v.at, 'import', v.key, ${importId}::uuid
      FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb) AS v(product_id uuid, rating smallint, body text, initial text, at timestamptz, key text)
      ON CONFLICT (account_id, import_key) WHERE import_key IS NOT NULL DO NOTHING` : 0;
    const skipped = new Set(errors.map((e) => e.row)).size;
    const result = { added, duplicates: values.length - added, skipped };
    if (added) await auditStoreChange(tx, ctx, 'commerce.reviews_imported', importId, result);
    return { ...result, import_id: added ? importId : null, errors: errors.sort((a, b) => a.row - b.row) };
  });
}

/** A file with reviews that still wait for approval. */
export interface ReviewImportFile { id: string; imported_at: string; pending: number }

/** The newest files with waiting reviews. */
export async function listReviewImports(ctx: TenantContext): Promise<ReviewImportFile[]> {
  return withTenant(ctx, async (tx) => (await tx.$queryRaw<{ id: string; at: Date; pending: number }[]>`
    SELECT import_id::text AS id, min(rated_at) AS at, count(*)::int AS pending FROM shop_reviews
    WHERE account_id=${ctx.accountId}::uuid AND import_key IS NOT NULL AND status='pending'
    GROUP BY import_id ORDER BY 2 DESC, 1 LIMIT 10`).map((r) => ({ id: r.id, imported_at: r.at.toISOString(), pending: r.pending })));
}

/** Publish the reviews of one file that still wait; those an admin hid stay hidden. Not found for another workspace's file. */
export async function publishReviewImport(ctx: Admin, id: string): Promise<number> {
  if (!isId(id)) throw new CatalogueError('not_found');
  return withTenant(ctx, async (tx) => {
    const [file] = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM shop_reviews WHERE account_id=${ctx.accountId}::uuid AND import_key IS NOT NULL AND import_id=${id}::uuid LIMIT 1`;
    if (!file) throw new CatalogueError('not_found');
    const published = await tx.$executeRaw`UPDATE shop_reviews SET status='published', moderated_by=${ctx.userId}::uuid, moderated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND import_key IS NOT NULL AND import_id=${id}::uuid AND status='pending'`;
    if (published) await auditStoreChange(tx, ctx, 'commerce.reviews_published', id, { published });
    return published;
  });
}
