/**
 * The reorder reminder for Shopify and WooCommerce orders (v1.4-j): queues the existing repeat_purchase notice, with the key the
 * notices always use, so an order gets at most one. Everything else (consent, a newer order, the template) is decided when it is
 * due, in order-followup.ts. Kept apart from that file, which imports external-orders.ts. Nothing here logs.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { winbackRemindersEnabled } from './winback-config';

/** A store can send an old order again at any time: past this age it must not start a reminder. */
const MAX_AGE_MS = 30 * 86_400_000;

/** Days after a store order ships until its reminder, or null when the workspace has it off. */
export async function externalReorderDaysTx(tx: TenantTransaction, accountId: string): Promise<number | null> {
  const [row] = await tx.$queryRaw<{ days: number | null }[]>`
    SELECT external_reorder_after_days AS days FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  return row?.days ?? null;
}

/** Called when a store order first ships or completes, in the transaction that records the delivery. */
export async function queueExternalReorderTx(tx: TenantTransaction, accountId: string, orderId: string, orderedAt: Date | null): Promise<void> {
  if (!winbackRemindersEnabled()) return;
  const now = Date.now();
  if (!orderedAt || now - orderedAt.getTime() > MAX_AGE_MS) return;
  const days = await externalReorderDaysTx(tx, accountId);
  if (days === null) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES('commerce.order_followup',${accountId}::uuid,${JSON.stringify({ orderId, kind: 'repeat_purchase' })}::jsonb,
      ${`ofu:${orderId}:repeat_purchase`},${new Date(now + days * 86_400_000)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
