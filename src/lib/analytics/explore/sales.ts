/**
 * Sales for the custom charts. The cohort and net merchandise are those of the Revenue card (commerce.ts): verified paid
 * orders by paid_at, less discounts, inclusive tax and processed refunds. One statement answers a card: one row per order,
 * grouped. The catalogue asks for admin, like the shop sales report; orders itself is closed to viewers (RLS).
 */

import { Prisma } from '@prisma/client';
import { ATTRIBUTION_WINDOW_DAYS } from '@/lib/broadcasts/attribution';
import { minorFromDb } from '@/lib/commerce/money';
import { countsAsRevenueSql } from '@/lib/commerce/revenue-cohort';
import { REVENUE_WINDOW_DAYS } from '@/lib/meta-ads/insights';
import { MAX_ROWS, MEASURES, type MeasureId } from './catalogue';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery, type SourceRow } from './source';

type Group = SourceQuery['group'];

/** Paid orders that count as revenue, for the orders row aliased `o`. */
const PAID = Prisma.sql`o.status IN ('paid','partially_shipped','dispatched','fulfilled','cancelled') AND ${countsAsRevenueSql}`;

const FIGURES = Prisma.sql`round(sum(f.net))::bigint AS net, count(DISTINCT f.id)::int AS orders, count(DISTINCT f.contact_id)::int AS buyers`;

/** What the largest groups are picked by. */
function rankSql(measure: MeasureId): Prisma.Sql {
  switch (measure) {
    case 'sales.revenue': return Prisma.sql`sum(f.net)`;
    case 'sales.orders': return Prisma.sql`count(DISTINCT f.id)`;
    case 'sales.average': return Prisma.sql`sum(f.net) / count(DISTINCT f.id)`;
    case 'sales.buyers': return Prisma.sql`count(DISTINCT f.contact_id)`;
    default: throw new Error(`Not a sales figure: ${measure}`);
  }
}

/** The fixed word an order (`p`) falls under. Every order gets exactly one, so the parts add up to the total. */
function wordSql(group: Group): Prisma.Sql {
  switch (group) {
    case 'orderSource': return Prisma.sql`p.source`;
    case 'payment': return Prisma.sql`CASE WHEN p.payment_method IN ('online','cod') THEN p.payment_method ELSE 'none' END`;
    case 'buyer': return Prisma.sql`CASE WHEN p.contact_id IS NULL THEN 'none' WHEN e.contact_id IS NOT NULL THEN 'returning' ELSE 'new' END`;
    // First match wins: the referral code used, then the ad clicked, then the campaign received.
    case 'marketing': return Prisma.sql`CASE WHEN r.order_id IS NOT NULL THEN 'referral' WHEN a.id IS NOT NULL THEN 'ad'
      WHEN m.id IS NOT NULL THEN 'campaign' ELSE 'none' END`;
    default: throw new Error(`Not a sales grouping: ${group}`);
  }
}

/** The lists the words above look up, each read once for all orders and holding an order or a buyer at most once. */
function lookups({ accountId, range }: SourceQuery, uses: (group: Group) => boolean): { ctes: Prisma.Sql; joins: Prisma.Sql } {
  const ctes: Prisma.Sql[] = [];
  const joins: Prisma.Sql[] = [];
  if (uses('buyer')) {
    // Bought before the period, at any time and in any currency.
    ctes.push(Prisma.sql`, earlier AS (
      SELECT DISTINCT o.contact_id FROM orders o
      WHERE o.account_id=${accountId}::uuid AND o.paid_at < ${fromSql(range)} AND ${PAID}
        AND o.contact_id IN (SELECT p.contact_id FROM paid p)
    )`);
    joins.push(Prisma.sql`LEFT JOIN earlier e ON e.contact_id=p.contact_id`);
  }
  if (uses('marketing')) {
    // The windows of the Ads and Campaigns screens: a click before paying, a message before ordering.
    ctes.push(Prisma.sql`, clicked AS (
      SELECT DISTINCT p.id FROM paid p JOIN ad_referrals x ON x.account_id=${accountId}::uuid AND x.contact_id=p.contact_id
        AND x.source_type='ad' AND x.source_id IS NOT NULL
        AND x.created_at <= p.paid_at AND x.created_at > p.paid_at - make_interval(days => ${REVENUE_WINDOW_DAYS})
    ), messaged AS (
      SELECT DISTINCT p.id FROM paid p JOIN broadcast_recipients b ON b.account_id=${accountId}::uuid AND b.contact_id=p.contact_id
        AND COALESCE(b.delivered_at, b.read_at) <= p.created_at
        AND COALESCE(b.delivered_at, b.read_at) > p.created_at - make_interval(days => ${ATTRIBUTION_WINDOW_DAYS})
    )`);
    joins.push(Prisma.sql`LEFT JOIN shop_referrals r ON r.account_id=${accountId}::uuid AND r.order_id=p.id
      LEFT JOIN clicked a ON a.id=p.id LEFT JOIN messaged m ON m.id=p.id`);
  }
  return { ctes: join(ctes), joins: join(joins) };
}

const join = (parts: Prisma.Sql[]) => (parts.length ? Prisma.join(parts, ' ') : Prisma.empty);

/** `facts`: key, name, part, id, contact_id and net, one row per order (per line for products). */
function factsSql({ accountId, range, group, where }: SourceQuery, part: Prisma.Sql, joins: Prisma.Sql): Prisma.Sql {
  const byLine = group === 'product' || where.some((f) => f.group === 'product');
  const product = Prisma.sql`COALESCE(p.product_id::text, 'r:' || p.retailer_id, 'n:' || COALESCE(p.line_name, p.sku), 'none')`;
  const state = Prisma.sql`NULLIF(btrim(p.state), '')`;
  const keyOf = (g: Group) => (g === 'product' ? product : g === 'state' ? Prisma.sql`COALESCE(lower(${state}), 'none')`
    : whenKey(g, Prisma.sql`p.paid_at`, range) ?? wordSql(g));
  const name = group === 'product' ? Prisma.sql`COALESCE(p.product_name, p.line_name, p.sku, p.retailer_id)` : group === 'state' ? state : Prisma.sql`NULL::text`;
  const facts = (from: string) => Prisma.sql`, facts AS (SELECT ${keyOf(group)} AS key, ${name} AS name, ${part} AS part, p.id, p.contact_id, p.net
      FROM ${Prisma.raw(from)} p ${joins} WHERE true${whereSql(where, keyOf)})`;
  if (byLine) {
    // The order's net is shared over its lines by their value after discount and inclusive tax (the shares of products.ts),
    // so products add up to the orders, give or take the rounding of each product.
    // The shares are worked out over the whole order, before a filter takes lines away.
    return Prisma.sql`, lines AS (
      SELECT p.*, i.id AS line_id, i.variant_id, NULLIF(i.retailer_id, '') AS retailer_id, NULLIF(i.sku, '') AS sku, NULLIF(i.name, '') AS line_name,
        i.quantity::numeric * i.unit_price_minor AS gross, CASE WHEN p.tax_inclusive THEN COALESCE(i.tax_minor, 0) ELSE 0 END AS line_tax
      FROM paid p LEFT JOIN order_items i ON i.account_id=${accountId}::uuid AND i.order_id=p.id
    ), weighed AS (
      SELECT l.*, GREATEST(l.gross - l.discount_minor * l.gross / NULLIF(sum(l.gross) OVER (PARTITION BY l.id), 0) - l.line_tax, 0) AS weight
      FROM lines l
    ), shared AS (
      SELECT w.id, w.contact_id, w.source, w.payment_method, w.created_at, w.paid_at, w.state, w.retailer_id, w.sku, w.line_name,
        s.id AS product_id, s.name AS product_name,
        COALESCE(w.net * w.weight / NULLIF(sum(w.weight) OVER (PARTITION BY w.id), 0), w.net::numeric / count(*) OVER (PARTITION BY w.id)) AS net
      FROM weighed w
      LEFT JOIN shop_variants v ON v.account_id=${accountId}::uuid AND v.id=w.variant_id
      LEFT JOIN shop_products s ON s.account_id=${accountId}::uuid AND s.id=v.product_id
    )${facts('shared')}`;
  }
  return facts('paid');
}

interface Row {
  key: string | null; part: string | null; name: string | null; net: bigint | null; orders: number | null; buyers: number | null;
  total_net: bigint | null; total_orders: number; total_buyers: number; currency: string | null; others: boolean | null;
}

function valuesOf(measures: MeasureId[], net: bigint | null, orders: number | null, buyers: number | null): SourceRow['values'] {
  const minor = minorFromDb(net) ?? 0;
  const all: SourceRow['values'] = {
    'sales.revenue': minor, 'sales.orders': orders ?? 0, 'sales.average': orders ? Math.round(minor / orders) : null, 'sales.buyers': buyers ?? 0,
  };
  return Object.fromEntries(measures.map((m) => [m, all[m] ?? null]));
}

export const salesSource: ExploreSource = {
  async run(query) {
    const { tx, accountId, range, group, split, measures, where } = query;
    // Counts alone need no currency: they cover every order.
    const money = measures.some((m) => MEASURES[m].unit === 'money');
    const { ctes, joins } = lookups(query, (g) => g === group || g === split || where.some((f) => f.group === g));
    const timed = whenKey(group, Prisma.sql`p.paid_at`, range) !== null;
    const named = group === 'product' || group === 'state';

    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      WITH cohort AS (
        SELECT o.id, o.contact_id, o.source, o.payment_method, o.created_at, o.paid_at, o.currency, o.discount_minor, o.tax_inclusive,
          o.shipping_address->>'state' AS state, o.amount_refunded_minor AS refunded,
          GREATEST(o.subtotal_minor - o.discount_minor - CASE WHEN o.tax_inclusive THEN COALESCE((
            SELECT sum(i.tax_minor) FROM order_items i WHERE i.account_id=o.account_id AND i.order_id=o.id), 0) ELSE 0 END, 0) AS merch
        FROM orders o
        WHERE o.account_id=${accountId}::uuid AND o.paid_at >= ${fromSql(range)} AND o.paid_at < ${toSql(range)} AND ${PAID}
      ), chosen AS (
        -- The store's currency when it sold in the period, else the one with the most orders.
        SELECT c.currency FROM cohort c GROUP BY c.currency
        ORDER BY COALESCE(c.currency=(SELECT s.currency FROM commerce_settings s WHERE s.account_id=${accountId}::uuid), false) DESC,
          count(*) DESC, c.currency LIMIT 1
      ), paid AS (
        SELECT c.*, c.merch - LEAST(c.refunded, c.merch) AS net FROM cohort c
        ${money ? Prisma.sql`WHERE c.currency=(SELECT currency FROM chosen)` : Prisma.empty}
      )${ctes}${factsSql(query, split ? wordSql(split as Group) : Prisma.sql`NULL::text`, joins)}, groups AS (
        SELECT f.key, ${named ? Prisma.sql`mode() WITHIN GROUP (ORDER BY f.name)` : Prisma.sql`NULL::text`} AS name, NULL::text AS part,
          ${FIGURES}, ${rankSql(measures[0])} AS size
        FROM facts f GROUP BY f.key ORDER BY size DESC, f.key ${timed ? Prisma.empty : Prisma.sql`LIMIT ${MAX_ROWS + 1}`}
      ), shown AS (
        ${split
          ? Prisma.sql`SELECT g.key, g.name, f.part, ${FIGURES}, g.size FROM groups g JOIN facts f ON f.key=g.key GROUP BY g.key, g.name, f.part, g.size`
          : Prisma.sql`SELECT * FROM groups`}
      ), totals AS (SELECT ${FIGURES} FROM ${where.length ? Prisma.sql`facts` : Prisma.sql`paid`} f)
      SELECT s.key, s.part, s.name, s.net, s.orders, s.buyers, t.net AS total_net, t.orders AS total_orders, t.buyers AS total_buyers,
        (SELECT currency FROM chosen) AS currency, (SELECT count(DISTINCT currency) > 1 FROM cohort) AS others
      FROM totals t LEFT JOIN shown s ON true ORDER BY s.size DESC, s.key, s.part`);

    const total = rows[0];
    return {
      // Without orders the totals still come back, on one row without a key.
      rows: rows.flatMap((r) => (r.key === null ? [] : [{
        key: r.key, ...(split ? { part: r.part ?? 'none' } : {}), ...(r.name ? { name: r.name.slice(0, 200) } : {}),
        values: valuesOf(measures, r.net, r.orders, r.buyers),
      }])),
      totals: valuesOf(measures, total?.total_net ?? null, total?.total_orders ?? null, total?.total_buyers ?? null),
      currency: money ? total?.currency ?? null : null,
      otherCurrencies: money && Boolean(total?.others),
    };
  },
};
