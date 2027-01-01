/**
 * Campaign sales: the orders and revenue a campaign (broadcast) brought in. The one definition:
 *
 *   An order is attributed to a campaign when the order's contact received that campaign's message
 *   (its broadcast_recipients row was delivered or read: delivered_at, else read_at) in the
 *   ATTRIBUTION_WINDOW_DAYS before the order was placed (orders.created_at), and that campaign is the
 *   latest one the contact received before the order (last touch: ties go to the later recipient row).
 *   Only orders in a paid state count (ATTRIBUTED_ORDER_STATUSES). Revenue is the order total less
 *   what was refunded (never below zero), summed per order currency: amounts in different currencies
 *   are never added together. A fully refunded order still counts as an order, with no revenue.
 *
 * One bounded query for any number of campaigns (the list page asks for its visible page at once).
 * attributedOrderIds names the orders behind one campaign's number, by the same rule.
 * It reads only rows of the caller's account: run it inside withTenant.
 */
import { Prisma } from '@prisma/client';
import { withoutJit } from '@/lib/analytics/queries';
import { campaignUsableSql } from '@/lib/analytics/usable-channels';
import type { TenantTransaction } from '@/lib/db/tenant';

export const ATTRIBUTION_WINDOW_DAYS = 7;
export const ATTRIBUTED_ORDER_STATUSES = ['paid', 'partially_shipped', 'dispatched', 'fulfilled'] as const;
/** The most campaigns one request may ask about (the list page shows 20). */
export const MAX_SALES_CAMPAIGNS = 50;
/** The most orders attributedOrderIds names (the newest ones). */
export const MAX_ATTRIBUTED_ORDER_IDS = 1000;

export interface CampaignSales {
  orders: number;
  /** Net revenue in minor units, one entry per order currency, largest first. */
  revenue: { currency: string; minor: number }[];
}

/**
 * The last touch: the latest campaign (`broadcast_id`, `variant_id`) this contact received in the window before a time, or
 * no row. Its alias is `t`, so `contact` and `at` may name any other table of the query around it.
 */
export const lastTouch = (accountId: string, contact: Prisma.Sql, at: Prisma.Sql): Prisma.Sql => Prisma.sql`
  SELECT t.broadcast_id, t.variant_id FROM broadcast_recipients t
  WHERE t.account_id=${accountId}::uuid AND t.contact_id=${contact}
    AND COALESCE(t.delivered_at, t.read_at) <= ${at}
    AND COALESCE(t.delivered_at, t.read_at) > ${at} - make_interval(days => ${ATTRIBUTION_WINDOW_DAYS})
  ORDER BY COALESCE(t.delivered_at, t.read_at) DESC, t.id DESC LIMIT 1`;

/**
 * `WITH … attributed` : one row per order of these campaigns (broadcast_id, variant_id of the recipient row that won
 * the last touch, currency, net, order_id, created_at). The one place the rule above is written.
 */
function attributedOrders(accountId: string, ids: readonly string[]): Prisma.Sql {
  const statuses = [...ATTRIBUTED_ORDER_STATUSES];
  // Candidates: paid orders whose contact received one of these campaigns in the window before the order.
  // Each candidate then goes to the latest campaign of any kind the contact received in its window, so a
  // later campaign outside the requested page still takes the order away from these.
  return Prisma.sql`WITH candidates AS (
      SELECT DISTINCT o.id, o.contact_id, o.created_at, o.currency,
        greatest(COALESCE(o.total_minor, o.subtotal_minor, 0) - o.amount_refunded_minor, 0) AS net
      FROM broadcast_recipients r
      JOIN orders o ON o.account_id=r.account_id AND o.contact_id=r.contact_id
        AND COALESCE(r.delivered_at, r.read_at) <= o.created_at
        AND COALESCE(r.delivered_at, r.read_at) > o.created_at - make_interval(days => ${ATTRIBUTION_WINDOW_DAYS})
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id = ANY(${ids}::uuid[]) AND r.contact_id IS NOT NULL
        AND o.status = ANY(${statuses}::text[])
    ), attributed AS (
      SELECT w.broadcast_id, w.variant_id, c.currency, c.net, c.id AS order_id, c.created_at
      FROM candidates c
      CROSS JOIN LATERAL (${lastTouch(accountId, Prisma.sql`c.contact_id`, Prisma.sql`c.created_at`)}) w
      WHERE w.broadcast_id = ANY(${ids}::uuid[])
    )`;
}

/** An A/B campaign's sales per version id; versions without orders are absent. Adds up to campaignSales. */
export async function campaignSalesByVersion(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<Record<string, CampaignSales>> {
  const rows = await tx.$queryRaw<{ variant_id: string; currency: string; orders: number; minor: bigint }[]>`
    ${attributedOrders(accountId, [broadcastId])}
    SELECT variant_id::text AS variant_id, currency, count(*)::int AS orders, sum(net)::bigint AS minor
    FROM attributed WHERE variant_id IS NOT NULL
    GROUP BY variant_id, currency ORDER BY variant_id, minor DESC, currency`;
  const out: Record<string, CampaignSales> = {};
  for (const row of rows) {
    const sales = (out[row.variant_id] ??= { orders: 0, revenue: [] });
    sales.orders += row.orders;
    sales.revenue.push({ currency: row.currency, minor: Number(row.minor) });
  }
  return out;
}

export async function campaignSales(tx: TenantTransaction, accountId: string, broadcastIds: readonly string[]): Promise<Record<string, CampaignSales>> {
  const ids = [...new Set(broadcastIds)].slice(0, MAX_SALES_CAMPAIGNS);
  const out: Record<string, CampaignSales> = Object.fromEntries(ids.map((id) => [id, { orders: 0, revenue: [] }]));
  if (!ids.length) return out;
  await withoutJit(tx);
  // A campaign the member may not see reads as an unknown one.
  const usable = (await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND ${campaignUsableSql(accountId)}`).map((row) => row.id);
  if (!usable.length) return out;
  const rows = await tx.$queryRaw<{ broadcast_id: string; currency: string; orders: number; minor: bigint }[]>`
    ${attributedOrders(accountId, usable)}
    SELECT broadcast_id::text AS broadcast_id, currency, count(*)::int AS orders, sum(net)::bigint AS minor
    FROM attributed
    GROUP BY attributed.broadcast_id, currency
    ORDER BY attributed.broadcast_id, minor DESC, currency`;
  for (const row of rows) {
    const sales = out[row.broadcast_id];
    if (!sales) continue;
    sales.orders += row.orders;
    sales.revenue.push({ currency: row.currency, minor: Number(row.minor) });
  }
  return out;
}

/** The orders campaignSales counts for one campaign, newest first, and the revenue of each (`net`, by id); `capped` when there are more than `max`. */
export async function attributedOrderIds(
  tx: TenantTransaction, accountId: string, broadcastId: string, max = MAX_ATTRIBUTED_ORDER_IDS,
): Promise<{ ids: string[]; net: Record<string, number>; capped: boolean }> {
  const rows = await tx.$queryRaw<{ id: string; net: bigint }[]>`
    ${attributedOrders(accountId, [broadcastId])}
    SELECT order_id::text AS id, net::bigint AS net FROM attributed ORDER BY created_at DESC, order_id DESC LIMIT ${max + 1}`;
  const kept = rows.slice(0, max);
  return { ids: kept.map((row) => row.id), net: Object.fromEntries(kept.map((row) => [row.id, Number(row.net)])), capped: rows.length > max };
}
