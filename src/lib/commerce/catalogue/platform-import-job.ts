/**
 * Import products from a connected Shopify or WooCommerce store (the pure part is platform-import.ts).
 *
 * An admin queues one import per workspace; the worker pulls the store a page at a time, maps each
 * product to the same rows the CSV import applies (matched by SKU, so a replay updates what it
 * created) and saves a checkpoint after every page: the cursor to resume from and the counters,
 * in one write. A crash between a page and its checkpoint repeats that one page, which finds its
 * SKUs and changes nothing twice. Imported products are drafts.
 *
 * Credentials: Shopify uses the stored token (loadShopifyToken, asked for each page).
 * WooCommerce has no API keys on file, so the admin types the consumer key and secret for this
 * import; they are encrypted into the job row, unreadable by the app role, and cleared when the job
 * ends. Requests go through safeFetch (public hosts only, no redirects, size and time caps). Nothing
 * here logs a credential, a response body or product content.
 *
 * The product sync (backlog 333, product-sync.ts) starts the same job by itself: rows with trigger='automatic'. They read the key from
 * the sync's own row, skip what did not change, and stop when the sync is turned off. Such a run works in passes: after about 30 seconds
 * the job queues the next one and ends, so campaigns of other workspaces get their turn in the bulk lane. An import by hand does not.
 */
import { memberAreaRole } from '@/lib/auth/custom-roles';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { isShopDomain } from '@/lib/integrations/shopify/oauth';
import { SHOPIFY_API_VERSION, parseScopes, scopesSatisfied } from '@/lib/integrations/shopify/config';
import { getShopifyStore, loadShopifyToken } from '@/lib/integrations/shopify/store';
import { listWooStores } from '@/lib/integrations/woocommerce/stores';
import { enqueueJob } from '@/lib/jobs/queue';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { safeFetch } from '@/lib/webhooks/safe-fetch';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { applyRows, applyStock } from './product-csv-import';
import { MAX_REPORTED_ERRORS, type RowError } from './product-csv';
import {
  MAX_CHANGED_PRODUCTS, MAX_IMPORT_PRODUCTS, mapWooProduct, nextWooPage, parseShopifyPage, parseWooCurrency, parseWooList, PlatformError, retryDecision, shopifyRequestBody,
  toImportRows, WOO_VARIATION_PAGES, WOO_VARIATIONS_PAGE, wooAuthHeader, wooProductsUrl, wooVariationsUrl,
  parseShopifyExists, shopifyExistsBody, shopifySyncQuery, wooCurrencyUrl, wooExistsUrl, planPlatformRows, type ImportRowsInput, type Platform,
  type SourceProduct, type StoreAnswer, type WooRaw,
} from './platform-import';
import { auditCatalogue, CatalogueError } from './products';
import {
  applySyncPage, hideMissing, markGone, openSync, productSyncEnabled, productSyncStatus, rivalProducts, settleSync, SyncStoppedError,
  type ProductSyncStatus, type StillThere,
} from './product-sync';
import { revalidateShop } from '../shop-cache';

export const PLATFORM_IMPORT_JOB = 'commerce.platform_import';
/** Before the shop domain in source_url of an automatic Shopify run: see product-sync-schedule.ts. */
export const SYNC_SOURCE = 'sync:';
/** How long one job of a sync works before it queues the next (a page is never cut). As long as a campaign's pass. */
export const SYNC_PASS_MS = 30_000;

// ------------------------------------------------------------ views

export interface PlatformImportView {
  id: string;
  platform: Platform;
  source_url: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  cancel_requested: boolean;
  pages_done: number;
  products_seen: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  error_count: number;
  errors: RowError[];
  error_code: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface PlatformStatus {
  shopify: { connected: boolean; shop_domain: string | null; scope_ok: boolean };
  woocommerce: { stores: { id: string; store_url: string; https: boolean }[] };
  imports: PlatformImportView[];
  /** Only while PRODUCT_SYNC_ENABLED is on. */
  sync?: ProductSyncStatus;
}

export async function listPlatformImports(tx: TenantTransaction, accountId: string): Promise<PlatformImportView[]> {
  const rows = await tx.$queryRaw<(Omit<PlatformImportView, 'created_at' | 'completed_at'> & { created_at: Date; completed_at: Date | null })[]>`
    SELECT id::text AS id, platform, source_url, status, cancel_requested, pages_done, products_seen, created_count, updated_count,
      skipped_count, error_count, errors, error_code, created_at, completed_at
    FROM shop_platform_imports WHERE account_id=${accountId}::uuid AND trigger='manual' ORDER BY created_at DESC, id DESC LIMIT 5`;
  return rows.map((r) => ({ ...r, errors: (r.errors ?? []) as RowError[], created_at: r.created_at.toISOString(), completed_at: r.completed_at?.toISOString() ?? null }));
}

/** What the import dialog needs: which platforms are connected (never a credential) and the latest imports. */
export async function platformStatus(tx: TenantTransaction, accountId: string): Promise<PlatformStatus> {
  const shop = await getShopifyStore(tx, accountId);
  const installed = shop && !shop.uninstalled_at && !shop.reconnect_required_at ? shop : null;
  const woo = await listWooStores(tx, accountId);
  return {
    shopify: {
      connected: !!installed,
      shop_domain: installed?.shop_domain ?? null,
      scope_ok: !!installed && scopesSatisfied(['read_products'], parseScopes(installed.scopes)),
    },
    woocommerce: { stores: woo.map((s) => ({ id: s.id, store_url: s.store_url, https: s.store_url.startsWith('https://') })) },
    imports: await listPlatformImports(tx, accountId),
    ...(productSyncEnabled() ? { sync: await productSyncStatus(tx, accountId) } : {}),
  };
}

// ------------------------------------------------------------ queueing

export type PlatformImportInput =
  | { platform: 'shopify' }
  | { platform: 'woocommerce'; storeId: string; consumerKey: string; consumerSecret: string };

const WOO_KEY = /^[A-Za-z0-9_]{8,120}$/;

/** Check the connection, store the job and queue the worker before answering. One import at a time per workspace (import_running). */
export async function queuePlatformImport(ctx: TenantContext & { userId: string }, input: PlatformImportInput): Promise<{ import_id: string }> {
  const target = await withTenant(ctx, async (tx) => {
    if (input.platform === 'shopify') {
      const store = await getShopifyStore(tx, ctx.accountId);
      if (!store || store.uninstalled_at || store.reconnect_required_at) throw new CatalogueError('platform_not_connected');
      if (!scopesSatisfied(['read_products'], parseScopes(store.scopes))) throw new CatalogueError('shopify_scope_missing');
      return { url: store.shop_domain, credentials: null as string | null };
    }
    if (!WOO_KEY.test(input.consumerKey)) throw new CatalogueError('invalid', 'consumer_key');
    if (!WOO_KEY.test(input.consumerSecret)) throw new CatalogueError('invalid', 'consumer_secret');
    const store = (await listWooStores(tx, ctx.accountId)).find((s) => s.id === input.storeId);
    if (!store) throw new CatalogueError('platform_not_connected');
    if (!store.store_url.startsWith('https://')) throw new CatalogueError('woo_https_required');
    return { url: store.store_url, credentials: encrypt(JSON.stringify({ key: input.consumerKey, secret: input.consumerSecret })) };
  });
  const id = await withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO shop_platform_imports(account_id, requested_by, platform, source_url, credentials_enc)
      VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${input.platform}, ${target.url}, ${target.credentials}) RETURNING id::text AS id`
      .catch((e: { code?: string; meta?: { code?: string }; message?: string }) => {
        if ((e?.meta?.code ?? e?.code) === '23505' || /23505|unique constraint/i.test(e?.message ?? '')) throw new CatalogueError('import_running');
        throw e;
      });
    await auditCatalogue(tx, ctx.accountId, ctx.userId, 'commerce.products_platform_queued', rows[0].id, { platform: input.platform });
    return rows[0].id;
  });
  try {
    await enqueueJob(PLATFORM_IMPORT_JOB, { importId: id }, { tenantId: ctx.accountId, dedupeKey: `${PLATFORM_IMPORT_JOB}:${id}` });
  } catch (error) {
    await finish(ctx.accountId, id, 'failed', 'queue_failed');
    throw error;
  }
  return { import_id: id };
}

/** Ask the worker to stop after the page it is on. Returns false when the import is not queued or running. */
export async function cancelPlatformImport(ctx: TenantContext & { userId: string }, id: string): Promise<boolean> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE shop_platform_imports SET cancel_requested=true
      WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND status IN ('queued','running') RETURNING id::text AS id`;
    if (rows[0]) await auditCatalogue(tx, ctx.accountId, ctx.userId, 'commerce.products_platform_cancel', id);
    return rows.length > 0;
  });
}

const worker = (accountId: string, userId?: string): TenantContext => ({ accountId, userId, role: 'owner' });

export async function finish(accountId: string, id: string, status: 'done' | 'failed' | 'canceled', errorCode: string | null) {
  await withTenant(worker(accountId), async (tx) => {
    const ended = await tx.$queryRaw<{ sync_id: string | null }[]>`
      UPDATE shop_platform_imports SET status=${status}, credentials_enc=NULL, cursor=NULL, error_code=${errorCode}, completed_at=now()
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status IN ('queued','running') RETURNING sync_id::text AS sync_id`;
    if (ended[0]?.sync_id) await settleSync(tx, accountId, id);
  }, getWorkerPrisma());
  revalidateShop(accountId);
}

// ------------------------------------------------------------ HTTP

export interface PlatformResponse { status: number; body: string; retryAfter: string | null }
export type PlatformFetch = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => Promise<PlatformResponse>;
export interface PlatformDeps { fetch: PlatformFetch; sleep: (ms: number) => Promise<void>; /** For tests. */ passMs?: number }

const BODY_CAP = 8 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 25_000;

/** The production fetcher: public hosts only, no redirects, a size and time cap. A refused host throws; a timeout or network error is status 0. */
export const defaultPlatformFetch: PlatformFetch = async (url, init) => {
  const r = await safeFetch(url, init, { timeoutMs: PAGE_TIMEOUT_MS, maxBytes: BODY_CAP });
  if (r.ok) return { status: r.status, body: r.body, retryAfter: r.retryAfter ?? null };
  if (r.error === 'blocked' || r.error === 'invalid_url') throw new PlatformError('blocked');
  if (r.error === 'too_large') throw new PlatformError('bad_response');
  return { status: 0, body: '', retryAfter: null };
};
const defaultDeps: PlatformDeps = { fetch: defaultPlatformFetch, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/** One request with the retry rules: rate limits and server trouble wait and try again, a refused login stops. */
async function ask(deps: PlatformDeps, assertLease: () => void, url: string, init: Parameters<PlatformFetch>[1],
  accept: (body: string) => 'ok' | 'throttled' = () => 'ok'): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    assertLease();
    const res = await deps.fetch(url, init);
    let verdict: ReturnType<typeof retryDecision> | null = null;
    if (res.status >= 200 && res.status < 300) {
      if (accept(res.body) === 'ok') return res.body;
      verdict = retryDecision(429, attempt, res.retryAfter);
    } else verdict = retryDecision(res.status, attempt, res.retryAfter);
    if (!verdict.retry) throw new PlatformError(verdict.code);
    await deps.sleep(verdict.delayMs);
  }
}

interface Page { products: SourceProduct[]; next: string | null; /** The store's, for a sync only. */ currency?: string }

const askShopify = (deps: PlatformDeps, assertLease: () => void, shop: string, token: string, body: string, accept: (body: string) => 'ok' | 'throttled') => {
  if (!isShopDomain(shop)) throw new PlatformError('not_connected');
  return ask(deps, assertLease, `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-shopify-access-token': token },
  }, accept);
};

/** What a run reads: `since` null is everything, a date what changed after it, undefined an import by hand. */
type Since = Date | null | undefined;

async function shopifyPage(deps: PlatformDeps, assertLease: () => void, shop: string, token: string, cursor: string | null, since: Since): Promise<Page> {
  let parsed: ReturnType<typeof parseShopifyPage> | null = null;
  const sync = since !== undefined;
  await askShopify(deps, assertLease, shop, token, shopifyRequestBody(cursor, sync ? shopifySyncQuery(since) : undefined),
    (body) => { parsed = parseShopifyPage(body, sync); return parsed.throttled ? 'throttled' : 'ok'; });
  const page = parsed as ReturnType<typeof parseShopifyPage> | null;
  if (!page) throw new PlatformError('bad_response');
  return { products: page.products, next: page.next, currency: page.currency };
}

async function shopifyStillThere(deps: PlatformDeps, assertLease: () => void, shop: string, token: string, ids: string[]): Promise<StoreAnswer> {
  let there: StoreAnswer | null = null;
  await askShopify(deps, assertLease, shop, token, shopifyExistsBody(ids), (body) => { there = parseShopifyExists(body, ids.length); return there ? 'ok' : 'throttled'; });
  if (!there) throw new PlatformError('bad_response');
  return there;
}

/** A shop's plugin may shorten a list, and then an id that is missing says nothing. So the missing ones are asked for alone until none of them comes. */
async function wooStillThere(deps: PlatformDeps, assertLease: () => void, storeUrl: string, auth: string, ids: string[]): Promise<StoreAnswer> {
  const there = new Set<string>();
  const forSale = new Set<string>();
  for (let missing = ids; missing.length;) {
    const list = parseWooList(await ask(deps, assertLease, wooExistsUrl(storeUrl, missing), { method: 'GET', headers: { accept: 'application/json', authorization: auth } }));
    const came = new Set(list.map((p) => String(p.id)));
    // Drafts and private products are in the store but not for sale there.
    for (const p of list) if (p.status === undefined || p.status === 'publish') forSale.add(String(p.id));
    if (!missing.some((id) => came.has(id))) break;
    for (const id of missing) if (came.has(id)) there.add(id);
    missing = missing.filter((id) => !came.has(id));
  }
  return { found: there, forSale };
}

/** Reading a shop's settings takes a key whose person manages WooCommerce. A key without that reads products only: then nothing is written. */
async function wooCurrency(deps: PlatformDeps, assertLease: () => void, storeUrl: string, auth: string): Promise<string> {
  try {
    return parseWooCurrency(await ask(deps, assertLease, wooCurrencyUrl(storeUrl), { method: 'GET', headers: { accept: 'application/json', authorization: auth } }));
  } catch (error) {
    if (error instanceof PlatformError && ['scope_missing', 'not_found', 'http_error'].includes(error.code)) throw new PlatformError('currency_unreadable');
    throw error;
  }
}

async function wooPage(deps: PlatformDeps, assertLease: () => void, storeUrl: string, auth: string, cursor: string | null, since: Since): Promise<Page> {
  if (!storeUrl.startsWith('https://')) throw new PlatformError('woo_https_required');
  const headers = { accept: 'application/json', authorization: auth };
  const page = cursor && /^\d{1,6}$/.test(cursor) ? Number(cursor) : 1;
  const list = parseWooList(await ask(deps, assertLease, wooProductsUrl(storeUrl, page, since), { method: 'GET', headers }));
  const products: SourceProduct[] = [];
  for (const product of list) {
    const raw: WooRaw = { product, variations: [] };
    if (product.type === 'variable' && typeof product.id === 'number') {
      for (let v = 1; v <= WOO_VARIATION_PAGES; v++) {
        const got = parseWooList(await ask(deps, assertLease, wooVariationsUrl(storeUrl, String(product.id), v), { method: 'GET', headers }));
        raw.variations.push(...got);
        if (got.length < WOO_VARIATIONS_PAGE) break;
      }
    }
    const mapped = mapWooProduct(raw);
    if (mapped) products.push(mapped);
    // A sync must know every product it was sent, or it would later miss this one.
    else if (since !== undefined) throw new PlatformError('bad_response');
  }
  // A shop's plugin may shorten a page, so a sync reads on until one is empty.
  const next = since === undefined ? nextWooPage(page, list.length) : list.length ? page + 1 : null;
  return { products, next: next === null ? null : String(next) };
}

// ------------------------------------------------------------ applying a page

interface PageApplied { created: number; updated: number; skipped: number; errors: RowError[] }

async function applyPage(ctx: { accountId: string; userId: string; role: 'owner' | 'admin' }, platform: Platform, products: SourceProduct[],
  firstRow: number, currency: string | null): Promise<PageApplied> {
  const items: ImportRowsInput[] = [];
  const errors: RowError[] = [];
  let skipped = 0;
  for (const [i, product] of products.entries()) {
    const mapped = toImportRows(product, firstRow + i, currency);
    errors.push(...mapped.errors);
    if (mapped.skipped) skipped++;
    if (mapped.rows.length) items.push({ product, rows: mapped.rows, row: firstRow + i });
  }
  const skus = [...new Set(items.flatMap((i) => i.rows.map((r) => r.sku)))];
  const out = await withTenant(ctx, async (tx) => {
    const found = skus.length ? await tx.$queryRaw<{ sku: string; product_id: string; id: string }[]>`
      SELECT sku, product_id::text AS product_id, id::text AS id FROM shop_variants
      WHERE account_id=${ctx.accountId}::uuid AND sku = ANY(${skus}::text[])` : [];
    const existing = new Map(found.map((f) => [f.sku, { productId: f.product_id, variantId: f.id }]));
    const plan = planPlatformRows(platform, items, existing);
    const applied = await applyRows(tx, ctx.accountId, ctx.userId, plan.planned, new Map(), existing, new Map());
    // What an import by hand wrote is no longer what the product sync wrote last: its next read compares again.
    const written = plan.planned.flatMap((p) => existing.get(p.row.sku)?.variantId ?? []);
    if (written.length) await tx.$executeRaw`UPDATE shop_variant_sources SET content_hash=NULL
      WHERE account_id=${ctx.accountId}::uuid AND variant_id = ANY(${written}::uuid[]) AND content_hash IS NOT NULL`;
    return { plan, applied };
  }, getPrisma(), { timeoutMs: 120_000 });
  const stockErrors = await applyStock(ctx.accountId, ctx.userId, out.applied.stock);
  return {
    created: out.applied.created, updated: out.applied.updated, skipped,
    errors: [...errors, ...out.plan.errors, ...out.applied.errors, ...stockErrors],
  };
}

/** One page of the sync. A product made again in the store holds the SKUs of the one it replaces, so those are looked up first. */
async function syncPage(ctx: { accountId: string; userId: string; role: 'owner' | 'admin' }, syncId: string, platform: Platform, products: SourceProduct[],
  firstRow: number, currency: string | null, stillThere: StillThere) {
  const rivals = (await rivalProducts(ctx, syncId, products)).slice(0, 50);
  if (rivals.length) {
    const there = await stillThere([...rivals, products[0].sourceId]);
    if (there.found.has(products[0].sourceId)) await markGone(ctx, syncId, rivals.filter((r) => !there.forSale.has(r)), false);
  }
  return applySyncPage(ctx, syncId, platform, products, firstRow, currency);
}

// ------------------------------------------------------------ the job

/** Queue the next job of a sync's run. False when somebody else saved something for this run meanwhile. */
async function nextPass(accountId: string, id: string, pages: number): Promise<boolean> {
  return withTenant(worker(accountId), async (tx) => {
    const mine = await tx.$executeRaw`UPDATE shop_platform_imports SET pages_done=pages_done+1
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='running' AND pages_done=${pages}`;
    if (mine) await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${PLATFORM_IMPORT_JOB},${accountId}::uuid,${JSON.stringify({ importId: id })}::jsonb,${`${PLATFORM_IMPORT_JOB}:${id}:${pages + 1}`},${defaultMaxAttempts(PLATFORM_IMPORT_JOB)})`;
    return mine > 0;
  }, getWorkerPrisma());
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The commerce.platform_import job (payload { importId }). Resumable: the cursor and the counters move
 * together after each page. A finished, failed or canceled import is a no-op. `deps` is for tests.
 *
 * A sync's run has several jobs, one after the other. pages_done counts what is saved, and every save of a run asks that it is still the
 * number this job knows. So of two jobs on one run (a worker that died after it queued the next job) one goes on and the other stops;
 * writing one page twice changes nothing. The next job is queued before this one ends: a run that is not finished
 * always has a job, or product_sync_stale_runs() finds it.
 */
export async function handlePlatformImportJob(accountId: string, payload: Record<string, unknown>,
  attempt_: { attempts: number; maxAttempts: number }, assertLease: () => void = () => {}, deps: PlatformDeps = defaultDeps): Promise<void> {
  const id = payload.importId;
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid platform import job');
  const w = getWorkerPrisma();
  const job = await withTenant(worker(accountId), async (tx) => {
    const rows = await tx.$queryRaw<{ platform: Platform; source_url: string; requested_by: string; credentials_enc: string | null;
      cursor: string | null; pages_done: number; products_seen: number; error_code: string | null; sync_id: string | null; since: Date | null }[]>`
      UPDATE shop_platform_imports SET status='running', started_at=COALESCE(started_at, now())
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status IN ('queued','running')
      RETURNING platform, source_url, requested_by::text AS requested_by, credentials_enc, cursor, pages_done, products_seen, error_code,
        sync_id::text AS sync_id, since`;
    return rows[0] ?? null;
  }, w);
  if (!job) return;
  const syncId = job.sync_id;
  if (syncId && !productSyncEnabled()) return void (await finish(accountId, id, 'canceled', null));
  const since: Since = syncId ? job.since : undefined;
  const sync = () => withTenant(worker(accountId), (tx) => openSync(tx, accountId, syncId!), w);
  const member = async () => {
    const role = await withTenant(worker(accountId), (tx) => memberAreaRole(tx, accountId, job.requested_by, 'shop'), w);
    return role === 'owner' || role === 'admin' ? { accountId, userId: job.requested_by, role } : null;
  };
  // Somebody else saved for this run. With another job of it waiting or running, that one goes on. Without one it was an earlier worker of
  // this same job, whose lease ran out: this job reads the row again and goes on, or the run would be left without a job.
  const overtaken = async () => {
    const [jobs] = await w.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE type=${PLATFORM_IMPORT_JOB} AND tenant_id=${accountId}::uuid
      AND payload->>'importId'=${id} AND status IN ('pending','running')`;
    if (jobs.n < 2) await handlePlatformImportJob(accountId, payload, attempt_, assertLease, deps);
  };
  const passEnds = Date.now() + (deps.passMs ?? SYNC_PASS_MS);
  try {
    let ctx = await member();
    if (!ctx) return void (await finish(accountId, id, 'failed', 'not_allowed'));
    const currency = (await withTenant(worker(accountId), (tx) => tx.$queryRaw<{ currency: string }[]>`
      SELECT currency FROM commerce_settings WHERE account_id=${accountId}::uuid`, w))[0]?.currency ?? null;

    let fetchPage: (cursor: string | null) => Promise<Page>;
    let stillThere: StillThere;
    if (job.platform === 'shopify') {
      const shop = syncId && job.source_url.startsWith(SYNC_SOURCE) ? job.source_url.slice(SYNC_SOURCE.length) : job.source_url;
      // Asked for each page: an import can take longer than an access token lasts.
      const token = async () => {
        const loaded = await loadShopifyToken(accountId);
        if (!loaded || loaded.shop !== shop) throw new PlatformError('not_connected');
        return loaded.accessToken;
      };
      const withToken = async <T>(call: (accessToken: string) => Promise<T>): Promise<T> => {
        const used = await token();
        try {
          return await call(used);
        } catch (error) {
          // The token was replaced between reading and using it: once more with the new one.
          const now = error instanceof PlatformError && error.code === 'unauthorized' ? await token() : used;
          if (now === used) throw error;
          return call(now);
        }
      };
      fetchPage = (cursor) => withToken((accessToken) => shopifyPage(deps, assertLease, shop, accessToken, cursor, since));
      stillThere = (ids) => withToken((accessToken) => shopifyStillThere(deps, assertLease, shop, accessToken, ids));
    } else {
      const auth = async () => {
        const saved = syncId ? (await sync()).key : job.credentials_enc ? JSON.parse(decrypt(job.credentials_enc)) as { key: string; secret: string } : null;
        if (!saved) throw new PlatformError('not_connected');
        return wooAuthHeader(saved.key, saved.secret);
      };
      let theirs: string | undefined;
      fetchPage = async (cursor) => {
        const login = await auth();
        if (syncId || currency) theirs ??= await wooCurrency(deps, assertLease, job.source_url, login);
        return { ...await wooPage(deps, assertLease, job.source_url, login, cursor, since), currency: theirs };
      };
      stillThere = async (ids) => wooStillThere(deps, assertLease, job.source_url, await auth(), ids);
    }

    // A run that reads changes has a higher limit: what it leaves out would not be read again.
    const most = since ? MAX_CHANGED_PRODUCTS : MAX_IMPORT_PRODUCTS;
    let limit = job.error_code;
    let cursor = job.cursor;
    let seen = job.products_seen;
    let pages = job.pages_done;
    // Saved pages and no cursor: a sync that has read everything and stopped before its end.
    let read = !!syncId && pages > 0 && cursor === null;
    const done = async () => {
      await withTenant(worker(accountId, job.requested_by), async (tx) => {
        const fin = await tx.$queryRaw<{ created_count: number; updated_count: number; skipped_count: number; error_count: number }[]>`
          UPDATE shop_platform_imports SET status='done', credentials_enc=NULL, cursor=NULL, completed_at=now(), error_code=${limit}
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='running'
          RETURNING created_count, updated_count, skipped_count, error_count`;
        if (fin[0] && syncId) await settleSync(tx, accountId, id);
        // An hourly run that changed nothing is no event.
        if (fin[0] && (!syncId || fin[0].created_count + fin[0].updated_count > 0)) await auditCatalogue(tx, accountId, job.requested_by, 'commerce.products_platform_imported', id,
          { platform: job.platform, created: fin[0].created_count, updated: fin[0].updated_count, skipped: fin[0].skipped_count, errors: fin[0].error_count });
      }, w);
      // In the worker there is no Next data cache to reach: a no-op there, and the shop pages' short TTL bounds staleness.
      revalidateShop(accountId);
    };
    for (let first = true; ; first = false) {
      assertLease();
      const flag = await withTenant(worker(accountId), (tx) => tx.$queryRaw<{ cancel_requested: boolean; running: boolean }[]>`
        SELECT cancel_requested, status='running' AS running FROM shop_platform_imports WHERE account_id=${accountId}::uuid AND id=${id}::uuid`, w);
      if (flag[0]?.cancel_requested) return void (await finish(accountId, id, 'canceled', null));
      if (syncId) {
        // Ended by another job of this run, or gone with its store.
        if (!flag[0]?.running) return;
        await sync();
        ctx = await member();
        if (!ctx) return void (await finish(accountId, id, 'failed', 'not_allowed'));
        // At least one page or one question for each job, so a slow store gets on too.
        if (!first && Date.now() >= passEnds) return void (await nextPass(accountId, id, pages) || await overtaken());
      }
      if (syncId && read) {
        // Ending it as read would lose the changes past the limit: it fails, and the next run starts from the same time.
        if (since && limit === 'product_limit') throw new PlatformError('too_many_changes');
        // Only a whole run, with products in it, says that others are missing.
        if (since === null && limit !== 'product_limit' && seen > 0 && await hideMissing(ctx, syncId, id, stillThere)) continue;
        return void (await done());
      }
      const page = await fetchPage(cursor);
      // Without a currency here, an import by hand refuses each product with a price itself.
      if ((syncId || currency) && page.currency !== currency) throw new PlatformError('currency_mismatch');
      const room = most - seen;
      const products = page.products.slice(0, Math.max(room, 0));
      const applied = syncId ? await syncPage(ctx, syncId, job.platform, products, seen + 1, currency, stillThere)
        : await applyPage(ctx, job.platform, products, seen + 1, currency);
      const reachedLimit = seen + products.length >= most && (page.next !== null || products.length < page.products.length);
      if (reachedLimit) limit = 'product_limit';
      else if ('planLimit' in applied && applied.planLimit) limit ??= 'plan_limit';
      const saved = await withTenant(worker(accountId), async (tx) => {
        const cur = await tx.$queryRaw<{ errors: RowError[] }[]>`SELECT errors FROM shop_platform_imports
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
        const merged = [...((cur[0]?.errors ?? []) as RowError[]), ...applied.errors].slice(0, MAX_REPORTED_ERRORS);
        return tx.$executeRaw`UPDATE shop_platform_imports SET cursor=${reachedLimit ? null : page.next}, pages_done=pages_done+1, error_code=${syncId ? limit : null},
          products_seen=products_seen+${products.length}, created_count=created_count+${applied.created}, updated_count=updated_count+${applied.updated},
          skipped_count=skipped_count+${applied.skipped}, error_count=error_count+${applied.errors.length}, errors=${JSON.stringify(merged)}::jsonb
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND (sync_id IS NULL OR (status='running' AND pages_done=${pages}))`;
      }, w);
      if (!saved && syncId) return void (await overtaken());
      pages++;
      seen += products.length;
      cursor = page.next;
      if (!reachedLimit && cursor !== null) continue;
      if (!syncId) return void (await done());
      read = true;
    }
  } catch (error) {
    if (error instanceof SyncStoppedError) return void (await finish(accountId, id, 'canceled', null));
    // A refusal no retry can fix ends the import with its code; anything else is retried until the attempts run out.
    if (error instanceof PlatformError) return void (await finish(accountId, id, 'failed', error.code));
    // The plan's products limit: pages already applied stay; retrying cannot help until the plan allows more.
    if (error instanceof PlanLimitError) return void (await finish(accountId, id, 'failed', 'plan_limit'));
    if (attempt_.attempts >= attempt_.maxAttempts) await finish(accountId, id, 'failed', 'import_failed');
    throw error;
  }
}
