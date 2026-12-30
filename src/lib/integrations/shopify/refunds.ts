import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { applyExternalRefundTx, externalOrdersEnabled, storeAmount } from '../external-orders';
import { fetchOrderRefundTotal } from './admin-api';
import { isShopDomain } from './oauth';
import { loadShopifyToken } from './store';

/**
 * The shopify.refund_sync job (fix-g), queued by a refunds/create webhook.
 *
 * The webhook is only a hint that an order was refunded: the amount is the order's total refunded so far, fetched from
 * the shop with the workspace's own token. So one refund counts once however often it is reported, and the job can be
 * repeated. An order not saved yet (its own webhook may still be on a retry) is looked for once more after RECHECK_HOURS;
 * then an order that was never saved, another shop's order and an order Shopify no longer lets us read
 * (older than the read_orders window) change nothing. No message, event or webhook goes out, and nothing is logged
 * but that Shopify refused.
 */

export const SHOPIFY_REFUND_SYNC_JOB = 'shopify.refund_sync';

/** Longer than Shopify keeps retrying a failed webhook (4 hours). */
const RECHECK_HOURS = 6;

export type RefundSyncResult =
  | 'off' | 'invalid' | 'store_gone' | 'order_not_saved' | 'not_found' | 'denied' | 'currency_mismatch' | 'updated' | 'unchanged';

export async function runShopifyRefundSync(
  accountId: string, payload: Record<string, unknown>, deps: { fetchImpl?: typeof fetch } = {},
): Promise<RefundSyncResult> {
  if (!externalOrdersEnabled()) return 'off';
  const { shop, orderId } = payload;
  if (typeof shop !== 'string' || !isShopDomain(shop) || typeof orderId !== 'string' || !/^\d{1,40}$/.test(orderId)) return 'invalid';
  const token = await loadShopifyToken(accountId);
  if (!token || token.shop !== shop) return 'store_gone';

  const worker = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());
  const [order] = await worker((tx) => tx.$queryRaw<{ currency: string }[]>`
    SELECT currency FROM orders
    WHERE account_id=${accountId}::uuid AND source='shopify' AND external_id=${orderId} AND external_store_id=${shop}`);
  if (!order) {
    if (payload.recheck !== true) await getWorkerPrisma().$executeRaw`
      INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES(${SHOPIFY_REFUND_SYNC_JOB},${accountId}::uuid,${JSON.stringify({ shop, orderId, recheck: true })}::jsonb,
        ${`shopify-refund-recheck:${accountId}:${orderId}:${new Date().toISOString().slice(0, 13)}`},now() + make_interval(hours => ${RECHECK_HOURS}::int))
      ON CONFLICT(dedupe_key) DO NOTHING`;
    return 'order_not_saved';
  }

  const total = await fetchOrderRefundTotal({ shop, accessToken: token.accessToken, orderId, fetchImpl: deps.fetchImpl });
  if (total.kind === 'retry') throw new Error('Shopify refund fetch must be retried');
  if (total.kind === 'denied') {
    // The token was replaced between reading and using it (an exchange ends the old one at once): ask again with the new one.
    if ((await loadShopifyToken(accountId))?.accessToken !== token.accessToken) throw new Error('Shopify refund fetch must be retried');
    console.error('[shopify] refund fetch denied');
  }
  if (total.kind !== 'ok') return total.kind;
  if (total.currency !== order.currency) return 'currency_mismatch';
  const refundedMinor = storeAmount(total.amount, total.currency);
  if (refundedMinor === null) return 'not_found';

  return worker((tx) => applyExternalRefundTx(tx, accountId, {
    source: 'shopify', externalId: orderId, storeId: shop, refundedMinor, full: total.financialStatus === 'REFUNDED', monotonic: true,
  }));
}
