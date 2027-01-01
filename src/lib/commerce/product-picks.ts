/**
 * Backlog 357: which products go together, and the picks for one customer. Behind PRODUCT_PICKS_ENABLED; the message is in
 * product-pick-message.ts.
 *
 * The count: commerce.product_pairs runs once per workspace and local night and replaces shop_product_pairs: in how many paid orders of
 * the last 180 days two products were together (from 3 on), and in how many each one was (the best sellers). Counting only, no AI.
 * Paid orders as in the customer groups (rfm.ts); free gifts do not count.
 *
 * The picks are worked out when they are asked for and never stored, so a sold-out product disappears at once and a deleted contact
 * leaves nothing behind. Nothing here logs a contact, an order or a product.
 */
import { Prisma } from '@prisma/client';
import { localDay, workspaceZoneOf } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { PICK_LIMITS as LIMITS, productPicksEnabled, type ProductPick } from './product-picks-config';
import { shopBaseUrlTx } from './shop-base-url';

export const PRODUCT_PAIRS_JOB = 'commerce.product_pairs';
const SCHEDULE_CHECK_MS = 10 * 60_000;

let lastScheduleCheck = 0;
export function resetProductPairsScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one count per workspace with a paid order and local day, from 02:00 there. Returns 0 without a query while the switch is off. */
export async function scheduleProductPairs(now: number = Date.now(), force = false): Promise<number> {
  if (!productPicksEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  // The workspaces of the customer groups: those with a paid order (20270221500000).
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, timezone FROM crm_rfm_refresh_accounts()`;
  const at = new Date(now);
  const entries = rows.flatMap((row) => {
    const zone = workspaceZoneOf(row.timezone);
    return Number(localParts(at, zone).hhmm.slice(0, 2)) < LIMITS.countHour ? []
      : [{ tenantId: row.account_id, dedupeKey: `product-pairs:${row.account_id}:${localDay(at, zone)}` }];
  });
  const queued = await enqueueTenantJobs(PRODUCT_PAIRS_JOB, {}, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

/** The nightly job. Readers see yesterday's rows until all of today's are there. Returns how many rows it wrote. */
export async function runProductPairs(accountId: string, now: Date = new Date()): Promise<number> {
  if (!productPicksEnabled()) return 0;
  const since = new Date(now.getTime() - LIMITS.windowDays * 86_400_000);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // Two counts at once (a retry beside a slow first run) would add the same rows twice.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`product_pairs:${accountId}`},0))`;
    await tx.$executeRaw`DELETE FROM shop_product_pairs WHERE account_id=${accountId}::uuid`;
    return tx.$executeRaw`
      INSERT INTO shop_product_pairs(account_id,product_id,suggested_id,orders)
      WITH lines AS MATERIALIZED (
        SELECT DISTINCT o.id AS order_id, v.product_id FROM orders o
        JOIN order_items i ON i.account_id=o.account_id AND i.order_id=o.id AND NOT i.is_gift
        JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
        WHERE o.account_id=${accountId}::uuid AND o.paid_at > ${since} AND o.status NOT IN ('cancelled','expired')
      ), baskets AS MATERIALIZED (
        SELECT array_agg(product_id) AS items FROM lines GROUP BY order_id HAVING count(*) BETWEEN 2 AND ${LIMITS.maxOrderProducts}
      ), pairs AS (
        -- Each order against itself only: joining lines to lines went wrong (quadratic) while a big store had no statistics yet.
        SELECT a.product_id, b.product_id AS suggested_id, count(*)::int AS orders
        FROM baskets k CROSS JOIN unnest(k.items) AS a(product_id) JOIN unnest(k.items) AS b(product_id) ON b.product_id<>a.product_id
        GROUP BY a.product_id, b.product_id HAVING count(*) >= ${LIMITS.minPairOrders}
      )
      SELECT ${accountId}::uuid, product_id, product_id, count(*)::int FROM lines GROUP BY product_id
      UNION ALL
      SELECT ${accountId}::uuid, r.product_id, r.suggested_id, r.orders FROM (
        SELECT p.*, row_number() OVER (PARTITION BY p.product_id ORDER BY p.orders DESC, p.suggested_id) AS place FROM pairs p) r
      WHERE r.place <= ${LIMITS.pairsPerProduct}`;
  }, getWorkerPrisma(), { timeoutMs: 120_000 });
}

/**
 * The products that fit this customer now, best first: bought together with what they bought, then what they looked at, then the best
 * sellers. Never one they have in an order already (also an unpaid one), nor one that is hidden, deleted, without a price, sold out or
 * a download (as in the other shop messages).
 * `views`: with what they looked at. Only the worker may read that (shop_product_views), and staff never see it: the side panel
 * leaves it out. Views exist only while the store has browse reminders on.
 */
export async function loadPicksTx(tx: TenantTransaction, accountId: string, contactId: string,
  { limit = 1, views = false }: { limit?: number; views?: boolean } = {}): Promise<ProductPick[]> {
  const viewed = views ? Prisma.sql`UNION ALL
      SELECT w.product_id, 2, extract(epoch FROM max(w.viewed_at))::float8 FROM shop_product_views w
      WHERE w.account_id=${accountId}::uuid AND w.contact_id=${contactId}::uuid GROUP BY w.product_id` : Prisma.empty;
  return tx.$queryRaw<ProductPick[]>`
    WITH bought AS MATERIALIZED (
      SELECT DISTINCT v.product_id FROM orders o
      JOIN order_items i ON i.account_id=o.account_id AND i.order_id=o.id
      JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
      WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contactId}::uuid AND o.status NOT IN ('cancelled','expired')
    ), found AS (
      SELECT r.suggested_id AS id, 1 AS tier, sum(r.orders)::float8 AS score FROM bought b
      JOIN shop_product_pairs r ON r.account_id=${accountId}::uuid AND r.product_id=b.product_id AND r.suggested_id<>r.product_id
      GROUP BY r.suggested_id
      ${viewed}
      UNION ALL
      (SELECT r.product_id, 3, r.orders::float8 FROM shop_product_pairs r
        JOIN shop_products p ON p.account_id=r.account_id AND p.id=r.product_id AND shop_product_live(p.status, p.publish_at, p.hide_at)
        WHERE r.account_id=${accountId}::uuid AND r.suggested_id=r.product_id AND NOT EXISTS (SELECT 1 FROM bought b WHERE b.product_id=r.product_id)
        ORDER BY r.orders DESC, r.product_id LIMIT 50)
    ), ranked AS (
      SELECT DISTINCT ON (id) id, tier, score FROM found ORDER BY id, tier, score DESC
    )
    SELECT p.id::text AS id, p.name FROM ranked r
    JOIN shop_products p ON p.account_id=${accountId}::uuid AND p.id=r.id AND shop_product_live(p.status, p.publish_at, p.hide_at) AND NOT p.is_digital
    WHERE NOT EXISTS (SELECT 1 FROM bought b WHERE b.product_id=r.id)
      AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL
        AND v.price_minor IS NOT NULL AND COALESCE(shop_variant_availability(v.account_id, v.id), 1) > 0)
    ORDER BY r.tier, r.score DESC, p.name, p.id LIMIT ${limit}`;
}

/** The best pick with its link in the published shop, or null when nothing fits or no shop is open. A worker transaction. */
export async function loadPickLinkTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<{ id: string; name: string; url: string } | null> {
  const [shop] = await tx.$queryRaw<{ handle: string }[]>`
    SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid AND published LIMIT 1`;
  if (!shop) return null;
  const [pick] = await loadPicksTx(tx, accountId, contactId, { views: true });
  // The id address on purpose, as in the browse reminder: it leads on to the product's current one.
  return pick ? { ...pick, url: `${await shopBaseUrlTx(tx, accountId, shop.handle)}/p/${pick.id}` } : null;
}

/** loadPickLinkTx in a worker transaction of its own, for a message that is about to go out. */
export const contactPick = (accountId: string, contactId: string) =>
  withTenant({ accountId, role: 'owner' }, (tx) => loadPickLinkTx(tx, accountId, contactId), getWorkerPrisma());
