/**
 * Products stay in sync (backlog 333): the import of platform-import-job.ts, started by the worker instead of by hand. Every hour it
 * reads what changed in the store, once a night everything. product-sync-schedule.ts starts the runs, product-sync-plan.ts decides
 * what a page changes; this file holds the settings, applies a page and ends a run.
 *
 * What must hold:
 * - The settings are read again in each transaction that writes a page (products, then stock) and under the lock that saving them takes.
 *   So nothing is overwritten after the owner chose "Prices and stock", left the stock out or turned the sync off.
 * - Nothing is written while the store sells in another currency than this shop, or does not say which.
 * - A product is only ever made a draft, never deleted, and only after a whole run: complete, below the product limit, with products in
 *   it, and after the store was asked about exactly the missing products once more. One that is archived or a draft in the store counts
 *   as missing.
 * - Every product read counts as seen, also when nothing is written for it or its data is refused.
 * - A WooCommerce key is kept only with the admin's agreement, encrypted, unreadable by the app role. It goes when the sync is turned
 *   off or the store is disconnected (the store's row takes this one with it), and when the store or we refuse it.
 */
import { Prisma } from '@prisma/client';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { parseScopes, scopesSatisfied } from '@/lib/integrations/shopify/config';
import { getShopifyStore } from '@/lib/integrations/shopify/store';
import { listWooStores } from '@/lib/integrations/woocommerce/stores';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { minorFromDb } from '../money';
import { applyRows, applyStock } from './product-csv-import';
import type { RowError } from './product-csv';
import {
  PlatformError, toImportRows, variantSku, WOO_VARIATION_PAGES, WOO_VARIATIONS_PAGE, type ImportRowsInput, type Platform, type SourceProduct,
  type StoreAnswer,
} from './platform-import';
import { planSync, syncHash, type SyncChoice, type SyncMode, type SyncTarget } from './product-sync-plan';
import { auditCatalogue, CatalogueError, unpublishProduct } from './products';

export const productSyncEnabled = (): boolean => process.env.PRODUCT_SYNC_ENABLED === 'true';

/** The sync was turned off, paused or deleted while a run was under way: the run ends and changes nothing more. */
export class SyncStoppedError extends Error {}

const MAX_FAILURES = 3;
const LISTED = 30;

/** Settings and pages of one workspace take turns. Ends with the transaction. */
async function lockSync(tx: TenantTransaction, accountId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`product-sync:${accountId}`}, 0))`;
}

// ------------------------------------------------------------ settings

export type SyncStoreRef = { platform: 'shopify' } | { platform: 'woocommerce'; storeId: string };
export type ProductSyncInput = SyncStoreRef & (
  | { on: false }
  | { on: true; mode: SyncMode; stock: boolean; /** WooCommerce, with the admin's agreement to keep it. */ key: { key: string; secret: string } | null });

const WOO_KEY = /^[A-Za-z0-9_]{8,120}$/;

/** The store the settings belong to. Turning on asks more: connected, with product access, over https. */
async function syncStore(tx: TenantTransaction, accountId: string, input: ProductSyncInput): Promise<{ shopify: string | null; woo: string | null }> {
  if (input.platform === 'shopify') {
    const store = await getShopifyStore(tx, accountId);
    if (!store || (input.on && (store.uninstalled_at || store.reconnect_required_at))) throw new CatalogueError('platform_not_connected');
    if (input.on && !scopesSatisfied(['read_products'], parseScopes(store.scopes))) throw new CatalogueError('shopify_scope_missing');
    return { shopify: store.id, woo: null };
  }
  const store = (await listWooStores(tx, accountId)).find((s) => s.id === input.storeId);
  if (!store) throw new CatalogueError('platform_not_connected');
  if (input.on && !store.store_url.startsWith('https://')) throw new CatalogueError('woo_https_required');
  return { shopify: null, woo: store.id };
}

/** Turn a store's sync on (or change it) or off, as an admin. Any change reads the whole store once more. */
export async function saveProductSync(ctx: TenantContext & { userId: string }, input: ProductSyncInput): Promise<void> {
  const { accountId, userId } = ctx;
  await withTenant(ctx, async (tx) => {
    const store = await syncStore(tx, accountId, input);
    // Prices are read as amounts of the shop's own currency: without one nothing could be written.
    if (input.on && !(await tx.$queryRaw<unknown[]>`SELECT 1 FROM commerce_settings WHERE account_id=${accountId}::uuid`).length)
      throw new CatalogueError('store_not_configured');
    await lockSync(tx, accountId);
    const [row] = await tx.$queryRaw<{ id: string; status: string; has_key: boolean }[]>`
      SELECT id::text AS id, status, has_key FROM shop_product_sync WHERE account_id=${accountId}::uuid
        AND (shopify_store_id=${store.shopify}::uuid OR woo_store_id=${store.woo}::uuid)`;
    if (!input.on) {
      if (!row || row.status === 'off') return;
      await tx.$executeRaw`UPDATE shop_product_sync SET status='off', credentials_enc=NULL, pause_code=NULL, paused_at=NULL, settings_at=now()
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
      await auditCatalogue(tx, accountId, userId, 'commerce.product_sync_off', row.id, { platform: input.platform });
      return;
    }
    const key = input.platform === 'woocommerce' ? input.key : null;
    if (key && !WOO_KEY.test(key.key)) throw new CatalogueError('invalid', 'consumer_key');
    if (key && !WOO_KEY.test(key.secret)) throw new CatalogueError('invalid', 'consumer_secret');
    if (input.platform === 'woocommerce' && !key && !row?.has_key) throw new CatalogueError('invalid', 'consumer_key');
    const sealed = key ? encrypt(JSON.stringify({ key: key.key, secret: key.secret })) : null;
    let id = row?.id;
    // The app role cannot read the stored key, so it is named only when it is replaced.
    const keyFields = sealed ? Prisma.sql`, credentials_enc=${sealed}, key_agreed_at=now(), key_agreed_by=${userId}::uuid` : Prisma.empty;
    if (id) await tx.$executeRaw`UPDATE shop_product_sync SET status='on', mode=${input.mode}, sync_stock=${input.stock}, turned_on_by=${userId}::uuid,
        settings_at=now(), next_run_at=now(), changes_read_until=NULL, failure_count=0, pause_code=NULL, paused_at=NULL${keyFields}
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    if (!id) id = (await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO shop_product_sync(account_id, shopify_store_id, woo_store_id, mode, sync_stock, credentials_enc, key_agreed_at, key_agreed_by, turned_on_by)
      VALUES(${accountId}::uuid, ${store.shopify}::uuid, ${store.woo}::uuid, ${input.mode}, ${input.stock}, ${sealed},
        CASE WHEN ${sealed}::text IS NOT NULL THEN now() END, CASE WHEN ${sealed}::text IS NOT NULL THEN ${userId}::uuid END, ${userId}::uuid)
      RETURNING id::text AS id`)[0].id;
    await auditCatalogue(tx, accountId, userId, 'commerce.product_sync_on', id, { platform: input.platform, mode: input.mode, stock: input.stock, new_key: !!sealed });
  });
}

/** What a page works with, held until its transaction ends. Throws SyncStoppedError when the sync is no longer on. */
async function readChoice(tx: TenantTransaction, accountId: string, syncId: string): Promise<SyncChoice> {
  await lockSync(tx, accountId);
  const [row] = await tx.$queryRaw<{ mode: SyncMode; stock: boolean }[]>`
    SELECT mode, sync_stock AS stock FROM shop_product_sync WHERE account_id=${accountId}::uuid AND id=${syncId}::uuid AND status='on'`;
  if (!row) throw new SyncStoppedError('The product sync is off');
  return row;
}

/** Worker: is the sync still on? For WooCommerce with its key, read for each page and never copied. */
export async function openSync(tx: TenantTransaction, accountId: string, syncId: string): Promise<{ key: { key: string; secret: string } | null }> {
  const [row] = await tx.$queryRaw<{ credentials_enc: string | null }[]>`
    SELECT credentials_enc FROM shop_product_sync WHERE account_id=${accountId}::uuid AND id=${syncId}::uuid AND status='on'`;
  if (!row) throw new SyncStoppedError('The product sync is off');
  return { key: row.credentials_enc ? JSON.parse(decrypt(row.credentials_enc)) as { key: string; secret: string } : null };
}

// ------------------------------------------------------------ one page

type Actor = { accountId: string; userId: string; role: 'owner' | 'admin' };
export interface SyncPageResult { created: number; updated: number; skipped: number; errors: RowError[]; /** New products did not fit the plan. */ planLimit: boolean }

/** All variants of this product were in the answer, so one that is missing is gone. */
const wholeProduct = (platform: Platform, p: SourceProduct) => p.variants.length > 0 && !p.variantsTruncated
  && !(platform === 'woocommerce' && p.variants.length >= WOO_VARIATIONS_PAGE * WOO_VARIATION_PAGES);

/**
 * Store products that hold a SKU of this page here, but are not on the page. Mostly the shop deleted a product and made it again: ask
 * the store about them before the page is applied, so that the new one can take over.
 */
export async function rivalProducts(ctx: Actor, syncId: string, products: readonly SourceProduct[]): Promise<string[]> {
  const skus = products.flatMap((p) => p.variants.map(variantSku));
  if (!skus.length) return [];
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT s.source_product_id AS id FROM shop_variant_sources s
    JOIN shop_variants v ON v.account_id=s.account_id AND v.id=s.variant_id
    WHERE s.account_id=${ctx.accountId}::uuid AND s.sync_id=${syncId}::uuid AND s.gone_at IS NULL AND v.sku = ANY(${skus}::text[])
      AND s.source_variant_id <> ALL(${products.flatMap((p) => p.variants.map((v) => v.sourceId))}::text[])
      AND s.source_product_id <> ALL(${products.map((p) => p.sourceId)}::text[])`);
  return rows.map((r) => r.id);
}

export async function applySyncPage(ctx: Actor, syncId: string, platform: Platform, products: readonly SourceProduct[], firstRow: number,
  currency: string | null): Promise<SyncPageResult> {
  const run = (allowNew: boolean) => withTenant(ctx, (tx) => writePage(tx, ctx, syncId, platform, products, firstRow, currency, allowNew),
    getPrisma(), { timeoutMs: 120_000 });
  let planLimit = false;
  const out = await run(true).catch((error: unknown) => {
    // No room for a new product: the ones already here still get their prices.
    if (!(error instanceof PlanLimitError)) throw error;
    planLimit = true;
    return run(false);
  });
  // Open orders here hold units the store has sold already: the count stops at those, and is set again on the next read.
  const again = new Set<number>();
  const stockErrors = await applyStock(ctx.accountId, ctx.userId, out.stock,
    { ready: async (tx) => {
      const { stock } = await readChoice(tx, ctx.accountId, syncId);
      // Turned off since the prices were written: these counts are still to be written if it is turned on again.
      if (!stock) for (const t of out.stock) again.add(t.row);
      return stock;
    }, held: (row) => again.add(row) });
  const errors = [...out.errors, ...stockErrors];
  // Remembered only now: a product with a problem, or one whose stock was not written, is written again on the next read.
  for (const e of errors) if (e.code !== 'variants_truncated') again.add(e.row);
  const done = out.hashes.filter((h) => !again.has(h.row));
  if (done.length) await withTenant(ctx, (tx) => tx.$executeRaw`
    UPDATE shop_variant_sources s SET content_hash=x.hash FROM jsonb_to_recordset(${JSON.stringify(done)}::jsonb) AS x(source text, hash text)
    WHERE s.account_id=${ctx.accountId}::uuid AND s.sync_id=${syncId}::uuid AND s.source_variant_id=x.source AND s.gone_at IS NULL`);
  return { created: out.created, updated: out.updated, skipped: out.skipped, errors, planLimit };
}

interface TargetRow {
  id: string; product_id: string; sku: string; archived: boolean; product_archived: boolean; price: bigint | null; compare_at: bigint | null; track: boolean;
}
const toTarget = (r: TargetRow): SyncTarget => ({ variantId: r.id, productId: r.product_id, sku: r.sku, archived: r.archived, productArchived: r.product_archived,
  priceMinor: minorFromDb(r.price), compareAtMinor: minorFromDb(r.compare_at), track: r.track });

async function writePage(tx: TenantTransaction, ctx: Actor, syncId: string, platform: Platform, products: readonly SourceProduct[], firstRow: number,
  currency: string | null, allowNew: boolean) {
  const { accountId, userId } = ctx;
  const choice = await readChoice(tx, accountId, syncId);
  const ids = products.map((p) => p.sourceId);
  // Seen, whatever happens to its data below: only this keeps a product from counting as gone.
  await tx.$executeRaw`UPDATE shop_variant_sources SET last_seen_at=now()
    WHERE account_id=${accountId}::uuid AND sync_id=${syncId}::uuid AND source_product_id = ANY(${ids}::text[])`;
  const known = await tx.$queryRaw<{ product: string; source: string; variant_id: string | null; hash: string | null; gone: boolean; archived: boolean }[]>`
    SELECT s.source_product_id AS product, s.source_variant_id AS source, s.variant_id::text AS variant_id, s.content_hash AS hash, s.gone_at IS NOT NULL AS gone,
      COALESCE(v.archived_at IS NOT NULL OR p.status='archived', false) AS archived
    FROM shop_variant_sources s
    LEFT JOIN shop_variants v ON v.account_id=s.account_id AND v.id=s.variant_id
    LEFT JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    WHERE s.account_id=${accountId}::uuid AND s.sync_id=${syncId}::uuid AND s.source_product_id = ANY(${ids}::text[])
    ORDER BY s.gone_at IS NULL, s.source_variant_id`;
  const bySourceId = new Map(known.map((k) => [k.source, k]));

  const result = { created: 0, updated: 0, skipped: 0, errors: [] as RowError[], stock: [] as { row: number; variantId: string; stock: number }[],
    hashes: [] as { source: string; hash: string; row: number }[] };
  const items: ImportRowsInput[] = [];
  const hashes: typeof result.hashes = [];
  const lost: string[] = [];
  for (const [i, product] of products.entries()) {
    const row = firstRow + i;
    const hash = syncHash(product, choice, currency);
    const same = product.variants.length > 0 && product.variants.every((v) => {
      const k = bySourceId.get(v.sourceId);
      // What is archived here gets nothing, so it has no digest: after it is restored it is written.
      return k && !k.gone && k.variant_id && (k.archived || k.hash === hash);
    });
    if (wholeProduct(platform, product)) {
      const there = new Set(product.variants.map((v) => v.sourceId));
      lost.push(...known.filter((k) => k.product === product.sourceId && !k.gone && !there.has(k.source)).map((k) => k.source));
    }
    if (same) continue;
    const mapped = toImportRows(product, row, currency);
    result.errors.push(...mapped.errors);
    if (mapped.skipped) result.skipped++;
    if (!mapped.rows.length) continue;
    items.push({ product, rows: mapped.rows, row });
    hashes.push(...product.variants.map((v) => ({ source: v.sourceId, hash, row })));
  }
  if (lost.length) await tx.$executeRaw`UPDATE shop_variant_sources SET gone_at=now(), content_hash=NULL
    WHERE account_id=${accountId}::uuid AND sync_id=${syncId}::uuid AND source_variant_id = ANY(${lost}::text[])`;
  if (!items.length) return result;

  const skus = items.flatMap((i) => i.rows.map((r) => r.sku));
  const linked = known.flatMap((k) => k.variant_id ?? []);
  const rows = await tx.$queryRaw<TargetRow[]>`
    SELECT v.id::text AS id, v.product_id::text AS product_id, v.sku, (v.archived_at IS NOT NULL OR p.status='archived') AS archived,
      p.status='archived' AS product_archived, v.price_minor AS price, v.compare_at_minor AS compare_at, v.track_inventory AS track
    FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    WHERE v.account_id=${accountId}::uuid AND (v.sku = ANY(${skus}::text[]) OR v.id = ANY(${linked}::uuid[]))`;
  const targets = new Map(rows.map((r) => [r.id, toTarget(r)]));
  const followed = await tx.$queryRaw<{ variant_id: string; source: string }[]>`
    SELECT variant_id::text AS variant_id, source_variant_id AS source FROM shop_variant_sources
    WHERE account_id=${accountId}::uuid AND sync_id=${syncId}::uuid AND gone_at IS NULL AND variant_id = ANY(${rows.map((r) => r.id)}::uuid[])`;
  const plan = planSync(platform, items, {
    bySource: new Map(known.flatMap((k) => (k.variant_id && targets.has(k.variant_id) ? [[k.source, targets.get(k.variant_id)!] as const] : []))),
    bySku: new Map([...targets.values()].map((t) => [t.sku, t])),
    followed: new Map(followed.map((f) => [f.variant_id, f.source])),
    // A live link comes last and wins.
    home: new Map(known.flatMap((k) => {
      const t = k.variant_id ? targets.get(k.variant_id) : undefined;
      return t ? [[k.product, { productId: t.productId, archived: t.productArchived }] as const] : [];
    })),
  }, choice, allowNew);

  // Our own SKUs, so that a variant the store renamed is found.
  const existing = new Map([...targets.values()].map((t) => [t.sku, { productId: t.productId, variantId: t.variantId }]));
  const applied = await applyRows(tx, accountId, userId, plan.planned, new Map(), existing, new Map());
  const newSkus = plan.links.flatMap((l) => l.newSku ?? []);
  const made = newSkus.length ? await tx.$queryRaw<{ id: string; sku: string }[]>`
    SELECT id::text AS id, sku FROM shop_variants WHERE account_id=${accountId}::uuid AND sku = ANY(${newSkus}::text[])` : [];
  const madeId = new Map(made.map((m) => [m.sku, m.id]));
  const links = plan.links.flatMap((l) => {
    const variant = l.newSku ? madeId.get(l.newSku) : l.variantId;
    // A new variant that was refused is not remembered: it is tried again on the next read.
    return variant === undefined ? [] : [{ product: l.sourceProductId, source: l.sourceVariantId, variant }];
  });
  if (links.length) await tx.$executeRaw`
    INSERT INTO shop_variant_sources(account_id, sync_id, source_product_id, source_variant_id, variant_id)
    SELECT ${accountId}::uuid, ${syncId}::uuid, x.product, x.source, x.variant
    FROM jsonb_to_recordset(${JSON.stringify(links)}::jsonb) AS x(product text, source text, variant uuid)
    ON CONFLICT (sync_id, source_variant_id) DO UPDATE SET source_product_id=EXCLUDED.source_product_id, variant_id=EXCLUDED.variant_id,
      content_hash=NULL, last_seen_at=now(), gone_at=NULL`;
  result.created = applied.created;
  result.updated = applied.updated + plan.stock.length;
  result.errors.push(...plan.errors, ...applied.errors);
  result.stock = [...applied.stock, ...plan.stock];
  const resting = new Set(plan.resting);
  result.hashes = hashes.filter((h) => !resting.has(h.source));
  return result;
}

// ------------------------------------------------------------ gone from the store

/** What the store says about these product ids now. */
export type StillThere = (ids: string[]) => Promise<StoreAnswer>;
const ASK_AT_ONCE = 50;

/** Products no longer for sale in the store: their links end, and with `hide` a published product without any other link becomes a draft. */
export async function markGone(ctx: Actor, syncId: string, ids: readonly string[], hide: boolean): Promise<void> {
  const { accountId, userId } = ctx;
  if (ids.length) await withTenant(ctx, async (tx) => {
    await readChoice(tx, accountId, syncId);
    const ended = await tx.$queryRaw<{ variant_id: string | null }[]>`UPDATE shop_variant_sources SET gone_at=now(), content_hash=NULL
      WHERE account_id=${accountId}::uuid AND sync_id=${syncId}::uuid AND source_product_id = ANY(${[...ids]}::text[]) AND gone_at IS NULL
      RETURNING variant_id::text AS variant_id`;
    const variants = ended.flatMap((e) => e.variant_id ?? []);
    if (!hide || !variants.length) return;
    const products = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT p.id::text AS id FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
      WHERE v.account_id=${accountId}::uuid AND v.id = ANY(${variants}::uuid[]) AND p.status='published'
        AND NOT EXISTS (SELECT 1 FROM shop_variants o JOIN shop_variant_sources s ON s.account_id=o.account_id AND s.variant_id=o.id AND s.gone_at IS NULL
          JOIN shop_product_sync y ON y.account_id=s.account_id AND y.id=s.sync_id AND y.status<>'off'
          WHERE o.account_id=p.account_id AND o.product_id=p.id)`;
    for (const p of products) await unpublishProduct(tx, accountId, userId, p.id);
  }, getPrisma(), { timeoutMs: 120_000 });
}

/**
 * After a whole run: products the run did not see, up to 50 of them; true when there may be more. Pages can shift while the store
 * changes, so not seeing one proves nothing. The store is asked about each, together with one product that was seen: an answer without
 * that one is not believed (whatever its status is by now). Each one asked about is settled, as gone or as seen, so calling this again
 * goes on where it stopped, also after a crash.
 */
export async function hideMissing(ctx: Actor, syncId: string, runId: string, stillThere: StillThere): Promise<boolean> {
  const { missing, seen } = await withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; seen: boolean }[]>`
      SELECT s.source_product_id AS id, bool_or(s.last_seen_at >= i.started_at) AS seen
      FROM shop_variant_sources s JOIN shop_platform_imports i ON i.account_id=s.account_id AND i.id=${runId}::uuid
      WHERE s.account_id=${ctx.accountId}::uuid AND s.sync_id=${syncId}::uuid AND s.gone_at IS NULL GROUP BY 1 ORDER BY 1`;
    return { missing: rows.filter((r) => !r.seen).map((r) => r.id), seen: rows.find((r) => r.seen)?.id };
  });
  if (!seen || !missing.length) return false;
  const ids = missing.slice(0, ASK_AT_ONCE);
  const { found, forSale } = await stillThere([...ids, seen]);
  if (!found.has(seen)) throw new PlatformError('bad_response');
  await markGone(ctx, syncId, ids.filter((id) => !forSale.has(id)), true);
  const there = ids.filter((id) => forSale.has(id));
  if (there.length) await withTenant(ctx, (tx) => tx.$executeRaw`UPDATE shop_variant_sources SET last_seen_at=now()
    WHERE account_id=${ctx.accountId}::uuid AND sync_id=${syncId}::uuid AND source_product_id = ANY(${there}::text[])`);
  return missing.length > ids.length;
}

// ------------------------------------------------------------ the end of a run

/** Trying again cannot help: somebody has to act. The key is refused or nobody answers for it any more, so it goes. */
const FINAL = new Set(['unauthorized', 'not_allowed']);

/**
 * Worker, in the transaction that ends the run. A good run moves "read until" to its own start; a third failure, or one that only a
 * person can fix, pauses the sync and tells the admins. A run that began before the settings changed says nothing about the new ones.
 */
export async function settleSync(tx: TenantTransaction, accountId: string, runId: string): Promise<void> {
  const [run] = await tx.$queryRaw<{ sync_id: string; status: string; error_code: string | null; platform: Platform; current: boolean }[]>`
    SELECT i.sync_id::text AS sync_id, i.status, i.error_code, i.platform, y.settings_at <= i.created_at AS current
    FROM shop_platform_imports i JOIN shop_product_sync y ON y.account_id=i.account_id AND y.id=i.sync_id
    WHERE i.account_id=${accountId}::uuid AND i.id=${runId}::uuid AND y.status='on' FOR UPDATE OF y`;
  if (!run?.current) return;
  if (run.status === 'done') {
    // A full run that stopped at the product limit did not read the rest: changes there stay to be read.
    await tx.$executeRaw`UPDATE shop_product_sync y SET failure_count=0,
        changes_read_until=CASE WHEN i.since IS NULL AND i.error_code='product_limit' THEN COALESCE(y.changes_read_until, i.created_at) ELSE i.created_at END,
        last_full_at=CASE WHEN i.since IS NULL THEN i.created_at ELSE y.last_full_at END
      FROM shop_platform_imports i WHERE i.account_id=${accountId}::uuid AND i.id=${runId}::uuid AND y.account_id=i.account_id AND y.id=i.sync_id`;
    return;
  }
  if (run.status !== 'failed') return;
  const code = run.error_code ?? 'import_failed';
  const final = FINAL.has(code);
  const now = final || code === 'currency_mismatch' || (code === 'scope_missing' && run.platform === 'shopify');
  const [paused] = await tx.$queryRaw<{ status: string; at: Date | null }[]>`UPDATE shop_product_sync SET failure_count=failure_count+1,
      status=CASE WHEN ${now} OR failure_count+1 >= ${MAX_FAILURES} THEN 'paused' ELSE status END,
      pause_code=CASE WHEN ${now} OR failure_count+1 >= ${MAX_FAILURES} THEN ${code} END,
      paused_at=CASE WHEN ${now} OR failure_count+1 >= ${MAX_FAILURES} THEN now() END,
      credentials_enc=CASE WHEN ${final} THEN NULL ELSE credentials_enc END
    WHERE account_id=${accountId}::uuid AND id=${run.sync_id}::uuid RETURNING status, paused_at AS at`;
  if (paused?.status !== 'paused') return;
  await auditCatalogue(tx, accountId, null, 'commerce.product_sync_paused', run.sync_id, { platform: run.platform, code });
  const t = getT('Commerce.catalogue.sync');
  const store = run.platform === 'shopify' ? 'Shopify' : 'WooCommerce';
  await createNotification(tx, {
    accountId, userIds: await workspaceAdmins(tx, accountId), event: 'automation_notice', title: t('alertTitle', { store }), body: t('alertBody', { store }),
    link: '/commerce/catalogue', dedupeKey: `product-sync:${run.sync_id}:${paused.at!.getTime()}`,
  });
}

// ------------------------------------------------------------ the screen

export interface ProductSyncView {
  platform: Platform;
  store_id: string;
  store: string;
  status: 'on' | 'paused' | 'off';
  mode: SyncMode;
  stock: boolean;
  /** WooCommerce: a key is stored. Never the key. */
  has_key: boolean;
  pause_code: string | null;
  /** Shopify has to be connected again before anything can be read. */
  reconnect: boolean;
  last_run: { status: string; error_code: string | null; at: string; created_count: number; updated_count: number; error_count: number; errors: RowError[] } | null;
  /** 'gone': no longer for sale in the store, so a draft here. 'options': the store has options this product lacks, or the other way round. */
  notes: { kind: 'gone' | 'options'; product_id: string; name: string }[];
}
export interface ProductSyncStatus { checkout_enabled: boolean; stores: ProductSyncView[] }

/** Every store with a sync, as an admin sees it. Stores without one are off with the defaults (the screen fills them in). */
export async function productSyncStatus(tx: TenantTransaction, accountId: string): Promise<ProductSyncStatus> {
  const [settings] = await tx.$queryRaw<{ checkout_enabled: boolean }[]>`SELECT checkout_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid`;
  const rows = await tx.$queryRaw<(Omit<ProductSyncView, 'last_run' | 'notes'> & { id: string; run: (Omit<NonNullable<ProductSyncView['last_run']>, 'at'> & { at: string }) | null })[]>`
    SELECT y.id::text AS id, CASE WHEN y.woo_store_id IS NULL THEN 'shopify' ELSE 'woocommerce' END AS platform,
      COALESCE(y.shopify_store_id, y.woo_store_id)::text AS store_id, COALESCE(s.shop_domain, w.store_url) AS store,
      y.status, y.mode, y.sync_stock AS stock, y.has_key, y.pause_code,
      (s.reconnect_required_at IS NOT NULL OR COALESCE(y.pause_code='scope_missing' AND y.woo_store_id IS NULL, false)) AS reconnect,
      (SELECT jsonb_build_object('status', i.status, 'error_code', i.error_code, 'at', COALESCE(i.completed_at, i.created_at),
          'created_count', i.created_count, 'updated_count', i.updated_count, 'error_count', i.error_count, 'errors', i.errors)
        FROM shop_platform_imports i WHERE i.account_id=y.account_id AND i.sync_id=y.id ORDER BY i.created_at DESC LIMIT 1) AS run
    FROM shop_product_sync y
    LEFT JOIN shopify_stores s ON s.account_id=y.account_id AND s.id=y.shopify_store_id
    LEFT JOIN woocommerce_stores w ON w.account_id=y.account_id AND w.id=y.woo_store_id
    WHERE y.account_id=${accountId}::uuid AND (w.id IS NOT NULL OR s.uninstalled_at IS NULL) ORDER BY y.created_at, y.id`;
  const stores: ProductSyncView[] = [];
  for (const { id, run, ...row } of rows) {
    const notes = row.status === 'off' ? [] : await tx.$queryRaw<ProductSyncView['notes']>`
      WITH linked AS (
        SELECT v.product_id, s.gone_at IS NULL AS live FROM shop_variant_sources s
        JOIN shop_variants v ON v.account_id=s.account_id AND v.id=s.variant_id AND v.archived_at IS NULL
        WHERE s.account_id=${accountId}::uuid AND s.sync_id=${id}::uuid
          AND NOT (s.gone_at IS NOT NULL AND EXISTS (SELECT 1 FROM shop_variant_sources n
            WHERE n.account_id=s.account_id AND n.sync_id=s.sync_id AND n.variant_id=s.variant_id AND n.gone_at IS NULL))
      ), missing AS (
        SELECT DISTINCT v.product_id FROM shop_variant_sources s
        JOIN shop_variant_sources o ON o.sync_id=s.sync_id AND o.source_product_id=s.source_product_id AND o.variant_id IS NOT NULL
        JOIN shop_variants v ON v.account_id=o.account_id AND v.id=o.variant_id
        WHERE s.account_id=${accountId}::uuid AND s.sync_id=${id}::uuid AND s.variant_id IS NULL AND s.gone_at IS NULL
      ), state AS (
        SELECT product_id, bool_or(live) AS live, bool_or(NOT live) AS lost FROM linked GROUP BY product_id
      )
      -- A published product none of whose options the store sells any more has to be looked at too.
      SELECT CASE WHEN state.live OR p.status='published' OR p.id IN (SELECT product_id FROM missing) THEN 'options' ELSE 'gone' END AS kind, p.id::text AS product_id, p.name
      FROM state JOIN shop_products p ON p.account_id=${accountId}::uuid AND p.id=state.product_id
      WHERE p.status<>'archived' AND (state.lost OR p.id IN (SELECT product_id FROM missing))
      ORDER BY 1, lower(p.name), p.id LIMIT ${LISTED}`;
    stores.push({ ...row, last_run: run, notes });
  }
  return { checkout_enabled: !!settings?.checkout_enabled, stores };
}
