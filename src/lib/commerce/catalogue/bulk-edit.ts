/**
 * Price, compare-at price and tags of many products at once: previewed, then saved in one transaction. The server works the change out
 * itself both times from what is stored, writes only the rows that differ (so nothing else is told to sync) and records each product and
 * each variant's old and new price. A preview carries a `check` of its prices; a save whose prices are not those is refused (conflict).
 * Category and status have their own list actions (product-form.ts).
 */
import { createHash } from 'node:crypto';
import type { TenantTransaction } from '@/lib/db/tenant';
import { currencyExponent, MAX_MINOR, minorFromDb } from '../money';
import { BULK_PRICE_MODES, BULK_ROUNDINGS, bulkCompare, bulkPrice, type BulkCompareRule, type BulkPriceRule } from './bulk-price-rules';
import { MAX_BULK } from './product-form';
import { asBody, CatalogueError, has, int, isId, MAX_TAGS, parseTags } from './products';

/** The most variants one change may reach. */
export const MAX_BULK_VARIANTS = 1000;
/** Lines a preview lists; the counts are of all of them. */
export const PREVIEW_LINES = 100;

export interface BulkEditChange { price: BulkPriceRule | null; compare: BulkCompareRule | null; tagsAdd: string[]; tagsRemove: string[] }
export interface BulkEditLine { product_id: string; name: string; sku: string | null; price_from: number | null; price_to: number | null;
  compare_from: number | null; compare_to: number | null }
export interface BulkEditResult { products: number; variants: number; skipped: number; lines: BulkEditLine[];
  /** What a save of these prices sends back; null where no price changes. */
  check: string | null }

export function parseBulkEdit(raw: unknown): { ids: string[]; change: BulkEditChange; preview: boolean; check: string | null } {
  const b = asBody(raw);
  const ids = b.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BULK || !ids.every(isId)) throw new CatalogueError('invalid', 'ids');
  let price: BulkPriceRule | null = null;
  if (has(b, 'price') && b.price !== null) {
    const p = asBody(b.price);
    const mode = p.mode as BulkPriceRule['mode'], round = (p.round ?? 'none') as BulkPriceRule['round'];
    if (!(BULK_PRICE_MODES as readonly unknown[]).includes(mode) || !(BULK_ROUNDINGS as readonly unknown[]).includes(round)) throw new CatalogueError('invalid', 'price');
    const [min, max] = mode === 'set' ? [1, MAX_MINOR] : mode === 'percent' ? [-9999, 100_000] : [-MAX_MINOR, MAX_MINOR];
    price = { mode, value: int(p, 'value', min, max), round };
  }
  let compare: BulkCompareRule | null = null;
  if (has(b, 'compare_at') && b.compare_at !== null) {
    const c = asBody(b.compare_at);
    if (c.mode === 'old') compare = { mode: 'old' };
    else if (c.mode === 'set') compare = { mode: 'set', value: c.value === null ? null : int(c, 'value', 0, MAX_MINOR) };
    else throw new CatalogueError('invalid', 'compare_at');
  }
  const tagsAdd = has(b, 'tags_add') ? parseTags(b.tags_add) : [];
  const tagsRemove = has(b, 'tags_remove') ? parseTags(b.tags_remove) : [];
  if (!price && !compare && !tagsAdd.length && !tagsRemove.length) throw new CatalogueError('invalid', 'change');
  return { ids: [...new Set((ids as string[]).map((x) => x.toLowerCase()))], change: { price, compare, tagsAdd, tagsRemove }, preview: b.preview === true,
    check: typeof b.check === 'string' ? b.check : null };
}

export async function bulkEditProducts(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<BulkEditResult> {
  const { ids, change, preview, check: seen } = parseBulkEdit(raw);
  const money = !!change.price || !!change.compare;
  let exponent = 0, currency = '';
  if (money) {
    // Shared lock: a concurrent currency change commits first or sees these prices.
    const [settings] = await tx.$queryRaw<{ currency: string }[]>`SELECT currency FROM commerce_settings WHERE account_id=${accountId}::uuid FOR SHARE`;
    if (!settings) throw new CatalogueError('store_not_configured', 'price');
    currency = settings.currency;
    exponent = currencyExponent(currency);
  }
  const products = await tx.$queryRaw<{ id: string; name: string; tags: string[] }[]>`
    SELECT id::text AS id, name, tags FROM shop_products WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const found = products.map((p) => p.id);
  const variants = money ? await tx.$queryRaw<{ id: string; product_id: string; sku: string; price_minor: bigint | null; compare_at_minor: bigint | null }[]>`
    SELECT id::text AS id, product_id::text AS product_id, sku, price_minor, compare_at_minor FROM shop_variants
    WHERE account_id=${accountId}::uuid AND product_id = ANY(${found}::uuid[]) AND archived_at IS NULL
    ORDER BY product_id, position, sku LIMIT ${MAX_BULK_VARIANTS + 1} FOR UPDATE` : [];
  if (variants.length > MAX_BULK_VARIANTS) throw new CatalogueError('invalid', 'ids', 'too_many');

  const lines: BulkEditLine[] = [];
  const writes: { id: string; product: string; price: number | null; compare: number | null; before: number | null; compareBefore: number | null }[] = [];
  const changed = new Set<string>();
  const name = new Map(products.map((p) => [p.id, p.name]));
  for (const v of variants) {
    const before = minorFromDb(v.price_minor), compareBefore = minorFromDb(v.compare_at_minor);
    const made = change.price ? bulkPrice(before, change.price, exponent, MAX_MINOR) : before;
    const price = made ?? before;
    // "The old price" is one only where the price changes: another price keeps the compare-at price it has.
    const compare = change.compare?.mode === 'old' && price === before ? compareBefore : bulkCompare(before, compareBefore, change.compare);
    if (price === before && compare === compareBefore) continue;
    writes.push({ id: v.id, product: v.product_id, price, compare, before, compareBefore });
    changed.add(v.product_id);
    if (lines.length < PREVIEW_LINES) lines.push({ product_id: v.product_id, name: name.get(v.product_id) ?? '', sku: v.sku,
      price_from: before, price_to: price, compare_from: compareBefore, compare_to: compare });
  }
  const tags: { id: string; tags: string[] }[] = [];
  if (change.tagsAdd.length || change.tagsRemove.length) {
    for (const p of products) {
      const next = [...new Set([...p.tags.filter((t) => !change.tagsRemove.includes(t)), ...change.tagsAdd])];
      // A product that would pass the limit keeps its tags.
      if (next.length > MAX_TAGS || JSON.stringify(next) === JSON.stringify(p.tags)) continue;
      tags.push({ id: p.id, tags: next });
      changed.add(p.id);
      if (!money && lines.length < PREVIEW_LINES) lines.push({ product_id: p.id, name: p.name, sku: null, price_from: null, price_to: null, compare_from: null, compare_to: null });
    }
  }
  // Every old and new price, so a price saved elsewhere since the preview is noticed instead of being changed a second time.
  const check = money ? createHash('sha256').update(JSON.stringify([currency, writes])).digest('hex') : null;
  if (!preview && check !== null && check !== seen) throw new CatalogueError('conflict', 'price');
  const result: BulkEditResult = { products: changed.size, variants: writes.length, skipped: ids.length - changed.size, lines, check };
  if (preview || !changed.size) return result;

  if (writes.length) {
    await tx.$executeRaw`
      UPDATE shop_variants v SET price_minor=x.price, compare_at_minor=x.compare
      FROM jsonb_to_recordset(${JSON.stringify(writes)}::jsonb) AS x(id uuid, price bigint, compare bigint)
      WHERE v.account_id=${accountId}::uuid AND v.id=x.id`;
    // One entry a variant (at most MAX_BULK_VARIANTS), as its own form writes. Prices are the seller's own configuration, not customer content.
    const audits = writes.map((w) => ({ id: w.id, metadata: { product_id: w.product, bulk: true,
      ...(w.price !== w.before && { price_from: w.before, price_to: w.price }),
      ...(w.compare !== w.compareBefore && { compare_at_from: w.compareBefore, compare_at_to: w.compare }) } }));
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      SELECT ${accountId}::uuid, ${userId}::uuid, 'commerce.variant_updated', x.id, x.metadata
      FROM jsonb_to_recordset(${JSON.stringify(audits)}::jsonb) AS x(id text, metadata jsonb)`;
  }
  for (const t of tags)
    await tx.$executeRaw`UPDATE shop_products SET tags=${t.tags}::text[] WHERE account_id=${accountId}::uuid AND id=${t.id}::uuid`;
  const touched = [...changed];
  await tx.$executeRaw`UPDATE shop_products SET version=version+1 WHERE account_id=${accountId}::uuid AND id = ANY(${touched}::uuid[])`;
  const metadata = JSON.stringify({ bulk: true, price: change.price, compare_at: change.compare, tags_added: change.tagsAdd.length, tags_removed: change.tagsRemove.length });
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT ${accountId}::uuid, ${userId}::uuid, 'commerce.products_bulk_edit', x, ${metadata}::jsonb FROM unnest(${touched}::text[]) x`;
  return result;
}
