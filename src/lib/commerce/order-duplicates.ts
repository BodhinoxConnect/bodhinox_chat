/**
 * "Possible duplicate" on an order (B02 329 b, DUPLICATE_ORDERS_ENABLED): the same contact placed an order with the same items and total
 * in the same shop at most 24 hours earlier, and neither is shipped, cancelled, expired or refunded. A hint for staff, computed when orders
 * are read: nothing is stored, merged or changed. Only the later order is marked, so the earliest one of a row of duplicates never is.
 * The walk-in customer of counter sales is many people, so those orders are never marked.
 *
 * Same shop: a chat cart that the buyer then finished in the Shopify checkout is not a second order. A line without a SKU is compared by
 * its name, which Shopify gives without the size or colour. Such a mark says so (`names_only`), and does not allow a cancel (order-cancel.ts).
 */

import type { TenantTransaction } from '@/lib/db/tenant';
import { walkInContactId } from './counter-sale';

export const DUPLICATE_WINDOW_HOURS = 24;
const OPEN = ['new', 'awaiting_payment', 'confirmed', 'paid'];
/** Earlier orders with the same total looked at for each order; keeps one very busy contact cheap. */
const MAX_EARLIER = 5;

export function duplicateOrdersEnabled(): boolean {
  return process.env.DUPLICATE_ORDERS_ENABLED === 'true';
}

/** The earlier order, with what orderRef needs to name it. */
export interface EarlierOrder {
  id: string; source: string; external_id: string | null; external_number: string | null;
  /** At least one line has no SKU: only its name is known to be the same, not its size or colour. */
  names_only?: true;
}

/**
 * The earliest matching order of each of `orderIds` that has one, by order id. Two statements for a whole page: the candidates come from
 * the contact index and only their items are read. `tx` is inside withTenant; only the caller's workspace is read.
 */
export async function loadPossibleDuplicates(tx: TenantTransaction, accountId: string, orderIds: string[]): Promise<Map<string, EarlierOrder>> {
  const out = new Map<string, EarlierOrder>();
  if (!orderIds.length) return out;
  const pairs = await tx.$queryRaw<(EarlierOrder & { later_id: string })[]>`
    SELECT o.id::text AS later_id, e.id::text AS id, e.source, e.external_id, e.external_number
    FROM orders o CROSS JOIN LATERAL (
      SELECT p.id, p.source, p.external_id, p.external_number, p.created_at FROM orders p
      WHERE p.account_id=${accountId}::uuid AND p.contact_id=o.contact_id AND p.source=o.source
        AND p.external_store_id IS NOT DISTINCT FROM o.external_store_id AND p.status = ANY(${OPEN}::text[]) AND p.refund_state='none'
        AND p.currency=o.currency AND COALESCE(p.total_minor,p.subtotal_minor)=COALESCE(o.total_minor,o.subtotal_minor)
        AND p.created_at >= o.created_at - make_interval(hours => ${DUPLICATE_WINDOW_HOURS}::int) AND (p.created_at,p.id) < (o.created_at,o.id)
      ORDER BY p.created_at, p.id LIMIT ${MAX_EARLIER}) e
    WHERE o.account_id=${accountId}::uuid AND o.id = ANY(${orderIds}::uuid[]) AND o.contact_id <> ${walkInContactId(accountId)}::uuid AND o.status = ANY(${OPEN}::text[]) AND o.refund_state='none'
    ORDER BY e.created_at, e.id`;
  if (!pairs.length) return out;
  const involved = [...new Set(pairs.flatMap((pair) => [pair.later_id, pair.id]))];
  const rows = await tx.$queryRaw<{ order_id: string; items: string; names_only: boolean }[]>`
    SELECT l.order_id::text AS order_id, jsonb_agg(jsonb_build_array(l.product,l.unit_price_minor,l.quantity) ORDER BY l.product,l.unit_price_minor)::text AS items,
      NOT bool_and(l.exact) AS names_only
    FROM (SELECT order_id, jsonb_build_array(variant_id,retailer_id,sku,name) AS product, unit_price_minor, sum(quantity) AS quantity,
        bool_and(COALESCE(variant_id::text,retailer_id,sku,name) IS NOT NULL) AS known,
        bool_and(COALESCE(variant_id::text,retailer_id,sku) IS NOT NULL) AS exact
      FROM order_items WHERE account_id=${accountId}::uuid AND order_id = ANY(${involved}::uuid[]) GROUP BY 1,2,3) l
    GROUP BY l.order_id HAVING bool_and(l.known)`;
  const items = new Map(rows.map((row) => [row.order_id, row]));
  for (const { later_id, ...earlier } of pairs) {
    const own = items.get(later_id);
    if (!out.has(later_id) && own && own.items === items.get(earlier.id)?.items) out.set(later_id, { ...earlier, ...(own.names_only && { names_only: true as const }) });
  }
  return out;
}
