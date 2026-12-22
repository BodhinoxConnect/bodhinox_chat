import { startCodConfirmationTx } from '@/lib/commerce/cart-followups';
import { quickReplyOptOut } from '@/lib/contacts/consent';
import type { TenantTransaction } from '@/lib/db/tenant';

/**
 * Cash on delivery confirmation for WooCommerce orders (v1.4-d): when it starts, which template buttons carry the
 * answer, and the job that writes the answer back to the store (cod-writeback.ts). The question itself and the
 * buyer's tap are the Bodhinox shop's (commerce/cart-followup-jobs.ts, which imports this file, never the reverse).
 */

/** On web (webhooks are processed there) and the worker. Without saved store orders there is nothing to confirm. */
export function wooCodConfirmEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WOOCOMMERCE_COD_CONFIRM_ENABLED === 'true' && env.EXTERNAL_ORDERS_ENABLED === 'true';
}

/** The WooCommerce statuses an admin can choose for a declined order; null = an order note only. */
export const COD_DECLINED_STATUSES = ['on-hold', 'cancelled'] as const;
export type CodDeclinedStatus = (typeof COD_DECLINED_STATUSES)[number];

/** onHold (left-c): also ask about orders the shop puts on hold. */
export interface WooCodSettings { enabled: boolean; declinedStatus: CodDeclinedStatus | null; onHold: boolean }

/** A saved WooCommerce order the shop keeps on hold: open, and its buyer may be asked or may answer (left-c). */
export const isWooOnHold = (order: { source: string; status: string; external_status: string | null }) =>
  order.source === 'woocommerce' && order.status === 'awaiting_payment' && order.external_status === 'on-hold';

/** The settings of a request body, or null when anything is missing or unknown. An older page sends no onHold: off. */
export function parseWooCodSettings(value: unknown): WooCodSettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { enabled, declinedStatus, onHold = false } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || typeof onHold !== 'boolean') return null;
  if (declinedStatus !== null && !(COD_DECLINED_STATUSES as readonly unknown[]).includes(declinedStatus)) return null;
  return { enabled, declinedStatus: declinedStatus as CodDeclinedStatus | null, onHold };
}

/**
 * Where a template's two answers are (button indexes): the first quick reply confirms, the second cancels. Null unless
 * there are exactly two, or when a label is an opt-out word: such a tap would stop all messages instead of answering.
 */
export function codTemplateButtons(buttons: readonly { type: string; text?: string }[] | null | undefined): { yes: number; no: number } | null {
  const replies = (Array.isArray(buttons) ? buttons : []).flatMap((b, index) => (b.type === 'QUICK_REPLY' ? [{ index, text: b.text ?? '' }] : []));
  if (replies.length !== 2 || replies.some((r) => quickReplyOptOut(r.text, null))) return null;
  return { yes: replies[0].index, no: replies[1].index };
}

/**
 * Asks the buyer of a saved WooCommerce order to confirm it, when its store asks. An order on hold is asked only when
 * the store also chose that (cod_confirm_on_hold). Runs in the transaction that saved the
 * order, on every delivery, and decides from the stored row: deliveries arrive in any order, and the contact may come
 * with a later one. An order is asked once, and never when it is over 24 hours old (an old order edited after an admin
 * switched this on). Changing the payment method away from cash on delivery and back clears cod_confirmation, so a
 * question or answer already recorded, or a question job that already ended, also counts as asked.
 */
export async function startWooCodConfirmationTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<void> {
  if (!wooCodConfirmEnabled()) return;
  const [ask] = await tx.$queryRaw<{ ok: number }[]>`
    SELECT 1 AS ok FROM orders o JOIN woocommerce_stores s ON s.account_id=o.account_id AND s.id::text=o.external_store_id
    WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid AND o.source='woocommerce' AND s.cod_confirm_enabled
      AND o.payment_method='cod' AND o.cod_confirmation IS NULL
      AND ((o.status='confirmed' AND o.external_status='processing')
        OR (s.cod_confirm_on_hold AND o.status='awaiting_payment' AND o.external_status='on-hold'))
      AND o.contact_id IS NOT NULL AND o.created_at > now() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM order_messages m WHERE m.account_id=o.account_id AND m.order_id=o.id AND m.kind='cod_confirm')
      AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id
        AND e.kind IN ('cod_customer_confirmed','cod_customer_declined'))
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key='cod_confirm:'||o.id::text AND j.status IN ('done','failed'))`;
  if (ask) await startCodConfirmationTx(tx, accountId, orderId);
}

export const STORE_COD_ANSWER_JOB = 'commerce.store_cod_answer';

/** Queues writing the buyer's answer to the store, in the transaction that stores it. Eight tries cover about 7.5 hours. */
export async function queueStoreCodAnswerTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${STORE_COD_ANSWER_JOB},${accountId}::uuid,${JSON.stringify({ orderId })}::jsonb,${`store_cod_answer:${orderId}`},8)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
