/**
 * Settlement (design E7, E8, E9): the ONLY writer of the financial effects of
 * a customer payment. A verified payment has exactly one source: a payment
 * link, or a WhatsApp Pay request (v2.1-b; proven by
 * whatsapp-pay/verify.ts, settled by settleWaPayPaymentTx below).
 * verifyAndSettle fetches the link and its payments from
 * Razorpay with the tenant's keys (outside any transaction), then
 * settlePaymentTx records the payment once per provider payment id and, under
 * the subject's row lock, credits the order or confirms the appointment, or
 * opens a payment exception. A webhook or a success page never settles.
 *
 * An order is credited in one of three ways: the amount due (creditOrderTx),
 * the balance of an order edit (creditEditBalanceTx), or the lower amount of a
 * "pay now instead of cash on delivery" offer (creditCodPrepaidTx, ie-f).
 *
 * Lock order: customer_payments row -> (WhatsApp Pay request row) -> order (or
 * appointment) row -> inventory rows (stock.ts). The amount due is computed here, at settle time, from the
 * order's own total and what was already credited, never from a value stored
 * when the link was made (the app role can insert links with any amount).
 */
import { createHash } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { minorFromDb } from '@/lib/commerce/money';
import { capiValue, queueConversionEventTx } from '@/lib/meta-ads/capi';
import { orderWebhookData } from '@/lib/webhooks/commerce-events';
import { commitTx, rereserveTx } from '@/lib/commerce/stock';
import { editBalanceReferences } from '@/lib/commerce/order-edit-reference';
import { queueDigitalDeliveryTx } from '@/lib/commerce/digital-delivery';
import { earnForOrderTx } from '@/lib/commerce/customer-ledger';
import { onOrderPaidTx } from '@/lib/commerce/referrals';
import { confirmPaidHoldTx } from '@/lib/appointments/paid';
import { queuePayRequestResumeTx, setPayBubbleStatusTx } from './whatsapp-pay/requests';
import { applyProviderState, notifyPaid, queuePaidWebhooksTx, queuePurchase, queueWebhookTx, selectLink, type LinkRow, type PaidOrderRow } from './links';
import { loadLinkSecrets, PaymentProviderError } from './providers';
import { PAYMENT_ID } from './razorpay';
import { isLinkProviderName, linkProvider, type LinkSecrets } from './link-provider';
import { PAYU_PAYMENT_ID } from './payu';
import { codShipmentExistsTx, matchingOfferTx } from './cod-prepaid-rules';
import { enqueueJobTx, openExceptionTx, orderEventTx, type ExceptionKind } from './ledger';

/** A payment proven captured by authoritative fetches, for one of our links or WhatsApp Pay requests (exactly one is set). */
export interface VerifiedPayment {
  accountId: string;
  paymentLinkId: string | null;
  /** The WhatsApp Pay request it pays (v2.1-b). */
  whatsappPayRequestId?: string | null;
  providerPaymentId: string;
  /** Razorpay key id the link (or request) was created with (payment_links / whatsapp_pay_requests.provider_key_id). */
  providerKeyId: string | null;
  /** The webhook payload's merchant account id, audit only. */
  providerAccountId: string | null;
  amountMinor: number;
  currency: string;
  status: 'authorized' | 'captured' | 'failed';
  method: string | null;
  capturedAt: Date | null;
  /** WhatsApp Pay only: the gateway order id Meta reported (stored on the request). */
  providerOrderId?: string | null;
}

export type SettleOutcome =
  | { kind: 'settled'; paymentId: string }
  | { kind: 'unattached'; paymentId: string }
  | { kind: 'exception'; paymentId: string; exception: string }
  | { kind: 'duplicate'; paymentId: string }
  | { kind: 'not_captured'; paymentId: string | null }
  | { kind: 'skipped'; reason: string };

export const ISSUE_RECEIPT_JOB = 'commerce.issue_receipt';

/** A link payment id: Razorpay's, or PayU's stored as 'payu_' + mihpayid (v1.5-h). */
export const LINK_PAYMENT_ID = /^(pay_[A-Za-z0-9]{1,40}|payu_[0-9]{1,30})$/;

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

/**
 * Fetch, verify and settle every captured payment of one link (idempotent;
 * safe to run concurrently with a webhook job, a reconcile or the sweep).
 * Throws on a provider or connection failure so a job retries.
 */
export async function verifyAndSettle(accountId: string, linkId: string, hint: { providerAccountId?: string | null } = {}): Promise<SettleOutcome[]> {
  const row = await worker(accountId, (tx) => selectLink(tx, accountId, { id: linkId }));
  if (!row) return [{ kind: 'skipped', reason: 'not_found' }];
  if (!row.provider_link_id) return [{ kind: 'skipped', reason: 'no_provider_link' }];
  if (!isLinkProviderName(row.provider)) return [{ kind: 'skipped', reason: 'not_connected' }];
  let secrets: LinkSecrets;
  try {
    // The link's own provider (PayU only while PAYU_ENABLED is on).
    secrets = await loadLinkSecrets(accountId, row.provider);
  } catch (error) {
    if (error instanceof PaymentProviderError) return [{ kind: 'skipped', reason: 'not_connected' }];
    throw error;
  }
  const keyId = secrets.provider === 'razorpay' ? secrets.keyId : secrets.merchantKey;
  // E8: never fetch a link made under other keys with the keys connected now.
  if (row.provider_key_id && row.provider_key_id !== keyId) {
    await worker(accountId, (tx) => openExceptionTx(tx, {
      accountId, kind: 'merchant_changed', subjectKey: `link:${row.id}`, paymentLinkId: row.id,
      orderId: row.order_id, appointmentId: row.appointment_id, detail: 'key_changed',
    }));
    return [{ kind: 'skipped', reason: 'merchant_changed' }];
  }
  const adapter = linkProvider(secrets.provider);
  const link = await adapter.fetch(secrets, row);
  if (link.id !== row.provider_link_id || link.referenceId !== row.reference_id) {
    await worker(accountId, (tx) => openExceptionTx(tx, {
      accountId, kind: 'payment_unmatched', subjectKey: `link:${row.id}`, paymentLinkId: row.id,
      orderId: row.order_id, appointmentId: row.appointment_id, detail: 'reference_mismatch',
    }));
    return [{ kind: 'skipped', reason: 'reference_mismatch' }];
  }
  // The fetched link is the truth for its own status too (a missed webhook, or a reconcile).
  if (link.status !== 'unknown' && link.status !== row.status) {
    await applyProviderState(accountId, row.id, { status: link.status, providerLinkId: link.id, shortUrl: link.shortUrl, expireBy: link.expireBy }, 'fetch');
  }
  const outcomes: SettleOutcome[] = [];
  const seen = new Set<string>();
  for (const entry of link.payments) {
    if (seen.has(entry.paymentId) || !adapter.paymentIdPattern.test(entry.paymentId)) continue;
    seen.add(entry.paymentId);
    // (b) the payment itself, with the same keys; its id came from the link's own payments[].
    const payment = await adapter.payment(secrets, entry);
    const status: VerifiedPayment['status'] | null = payment.status === 'captured' ? 'captured' : payment.status === 'authorized' ? 'authorized' : null;
    if (!status || payment.amountMinor <= 0) {
      outcomes.push({ kind: 'not_captured', paymentId: null });
      continue;
    }
    const verified: VerifiedPayment = {
      accountId, paymentLinkId: row.id, providerPaymentId: payment.id, providerKeyId: row.provider_key_id,
      providerAccountId: hint.providerAccountId ?? null, amountMinor: payment.amountMinor, currency: payment.currency,
      status, method: payment.method, capturedAt: payment.createdAt ? new Date(payment.createdAt * 1000) : null,
    };
    const outcome = await worker(accountId, (tx) => settlePaymentTx(tx, verified));
    outcomes.push(outcome);
    // A refund delivery that ran before this payment was recorded found no row and changed nothing;
    // Razorpay's refund list is the truth, so it is applied now (idempotent per provider refund id). PayU refunds are made in its dashboard.
    if (secrets.provider === 'razorpay' && payment.amountRefundedMinor > 0 && 'paymentId' in outcome && outcome.paymentId) {
      const { syncProviderRefunds } = await import('./refunds');
      await syncProviderRefunds(accountId, payment.id);
    }
  }
  if (!outcomes.length) outcomes.push({ kind: 'not_captured', paymentId: null });
  return outcomes;
}

interface PaymentRow {
  id: string;
  status: string;
  settlement: string;
  amount_minor: bigint | number;
  currency: string;
}

export interface OrderLockRow {
  id: string;
  status: string;
  source: string;
  external_id: string | null;
  priced_at: Date | null;
  total_minor: bigint | number | null;
  subtotal_minor: bigint | number;
  amount_paid_minor: bigint | number;
  currency: string;
  contact_id: string | null;
  conversation_id: string | null;
  /** 'cod' for cash on delivery (absent on older fixtures = online). */
  payment_method?: string;
  paid_at?: Date | null;
  finished_at?: Date | null;
}

/** The order row under FOR UPDATE (the caller already holds the payment row lock when there is one). */
export async function lockOrderTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<OrderLockRow | null> {
  const rows = await tx.$queryRaw<OrderLockRow[]>`
    SELECT id::text AS id,status,source,external_id,priced_at,total_minor,subtotal_minor,amount_paid_minor,currency,
      contact_id::text AS contact_id,conversation_id::text AS conversation_id,payment_method,paid_at,finished_at
    FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

/** What is still due on an order: its own total (or the cart subtotal of a legacy order) minus what was credited. */
export function orderDue(order: Pick<OrderLockRow, 'total_minor' | 'subtotal_minor' | 'amount_paid_minor'>): number {
  const total = minorFromDb(order.total_minor ?? order.subtotal_minor) ?? 0;
  return total - (minorFromDb(order.amount_paid_minor) ?? 0);
}

/** Order statuses a payment can be credited to directly. 'expired' needs its stock back first. */
const PAYABLE = new Set(['new', 'confirmed', 'awaiting_payment']);
const ALREADY_PAID = new Set(['paid', 'partially_shipped', 'dispatched', 'fulfilled', 'payment_review']);
/** A cash-on-delivery order ships before its cash arrives, so it stays payable once dispatched or delivered. */
const COD_SHIPPED = new Set(['partially_shipped', 'dispatched', 'fulfilled']);

/**
 * How a payment for this order would settle, before any write (design E9).
 * 'credit' and 'late' credit it; anything else is an exception kind.
 */
export function orderSettlementPlan(
  order: Pick<OrderLockRow, 'status' | 'currency' | 'total_minor' | 'subtotal_minor' | 'amount_paid_minor' | 'payment_method' | 'paid_at' | 'finished_at'>,
  payment: { amountMinor: number; currency: string },
): 'credit' | 'late' | ExceptionKind {
  if (order.status === 'cancelled') return 'payment_on_closed_order';
  // A cart finished in the Shopify store (340) was ordered there: money that still arrives here is for the team to return, not a second order.
  if (order.finished_at && !order.paid_at) return 'payment_on_closed_order';
  const unpaidCodShipped = order.payment_method === 'cod' && !order.paid_at && COD_SHIPPED.has(order.status);
  if (ALREADY_PAID.has(order.status) && !unpaidCodShipped) return 'duplicate_payment';
  if (!PAYABLE.has(order.status) && order.status !== 'expired' && !unpaidCodShipped) return 'payment_on_closed_order';
  if (payment.currency !== order.currency) return 'currency_mismatch';
  const due = orderDue(order);
  if (due <= 0) return 'duplicate_payment';
  if (payment.amountMinor !== due) return 'amount_mismatch';
  return order.status === 'expired' ? 'late' : 'credit';
}

/**
 * Credits a payment row to an order the caller has locked: commits its stock
 * (a priced order), commits the coupon, moves it to paid, adds the amount and
 * queues the receipt, Purchase, order.paid and (for a link) payment_link.paid
 * and the agent alert, all in this transaction. `late` first takes the stock
 * back (rereserve); returns false, writing nothing, when it is gone.
 *
 * `paymentId` null (Phase 8): nothing was left to pay at checkout (store credit
 * and loyalty points paid it in full, or its total is zero: event 'free_order'
 * instead of 'paid_with_credit'), so there is no payment row; the receipt is
 * issued for the order instead, and the rest (stock, coupon, digital delivery,
 * the paid events) is the same. Loyalty points are earned here, once per order.
 */
export async function creditOrderTx(tx: TenantTransaction, input: {
  accountId: string;
  order: OrderLockRow;
  paymentId: string | null;
  amountMinor: number;
  link: LinkRow | null;
  late: boolean;
  actorUserId: string | null;
}): Promise<boolean> {
  const { accountId, order } = input;
  if (input.late) {
    if (!(await rereserveTx(tx, accountId, order.id))) return false;
  }
  if (order.priced_at) await commitTx(tx, accountId, order.id);
  const coupons = await tx.$queryRaw<{ coupon_id: string; was: string }[]>`
    UPDATE coupon_redemptions r SET status='committed' FROM (SELECT id, status AS was FROM coupon_redemptions
      WHERE account_id=${accountId}::uuid AND order_id=${order.id}::uuid AND status<>'committed') p
    WHERE r.id=p.id RETURNING r.coupon_id::text AS coupon_id, p.was`;
  // A cash-on-delivery order paid once dispatched or delivered keeps that status (it never goes back to paid).
  const paid = await tx.$queryRaw<PaidOrderRow[]>`UPDATE orders o
    SET status=CASE WHEN o.status IN ('partially_shipped','dispatched','fulfilled') THEN o.status ELSE 'paid' END, paid_at=COALESCE(o.paid_at, now()),
      amount_paid_minor=o.amount_paid_minor + ${BigInt(input.amountMinor)}
    WHERE o.account_id=${accountId}::uuid AND o.id=${order.id}::uuid
    RETURNING o.id::text AS id,o.source,o.external_id,o.status,o.total_minor,o.subtotal_minor,o.currency,
      o.contact_id::text AS contact_id,o.conversation_id::text AS conversation_id,
      (SELECT count(*)::int FROM order_items i WHERE i.account_id=o.account_id AND i.order_id=o.id) AS item_count`;
  if (input.paymentId) await tx.$executeRaw`UPDATE customer_payments SET settlement='settled', order_id=${order.id}::uuid
    WHERE account_id=${accountId}::uuid AND id=${input.paymentId}::uuid`;
  // No payment row: store credit and points paid it, or a zero total left nothing to pay (a free order).
  const unpaidKind = (minorFromDb(order.total_minor ?? order.subtotal_minor) ?? 0) === 0 ? 'free_order' : 'paid_with_credit';
  await orderEventTx(tx, accountId, order.id, input.link ? 'payment_captured' : input.paymentId ? 'payment_recorded' : unpaidKind,
    { actorUserId: input.actorUserId });
  // Loyalty points for a paid order, once (a replay finds the entry). After the stock work: the ledger lock comes last.
  await earnForOrderTx(tx, accountId, order.id);
  // The referral reward, once the hold has passed (a replay finds the queued job).
  await onOrderPaidTx(tx, accountId, order.id);
  if (input.late) {
    await orderEventTx(tx, accountId, order.id, 'late_payment_restocked');
    for (const c of coupons.filter((x) => x.was === 'released')) {
      // Reinstated even above its limit: the customer already paid the discounted total.
      const over = await tx.$queryRaw<{ over: boolean }[]>`SELECT (c.max_redemptions IS NOT NULL AND
        (SELECT count(*) FROM coupon_redemptions r WHERE r.account_id=c.account_id AND r.coupon_id=c.id AND r.status<>'released') > c.max_redemptions) AS over
        FROM coupons c WHERE c.account_id=${accountId}::uuid AND c.id=${c.coupon_id}::uuid`;
      if (over[0]?.over) await orderEventTx(tx, accountId, order.id, 'coupon_over_limit');
    }
  }
  // The receipt: for the payment, or for the order itself when store credit and points paid all of it.
  if (input.paymentId) await enqueueJobTx(tx, accountId, ISSUE_RECEIPT_JOB, { paymentId: input.paymentId }, `receipt:${input.paymentId}`);
  else await enqueueJobTx(tx, accountId, ISSUE_RECEIPT_JOB, { orderId: order.id }, `receipt:order:${order.id}`);
  // A digital product is sent once, when the order is paid (queued with the payment; a replay is a no-op).
  await queueDigitalDeliveryTx(tx, accountId, order.id);
  const paidOrder = paid[0] ?? null;
  if (input.link) {
    await notifyPaid(tx, input.link);
    await queuePurchase(tx, accountId, input.link, paidOrder);
    await queuePaidWebhooksTx(tx, accountId, input.link, paidOrder);
  } else if (paidOrder) {
    const total = minorFromDb(paidOrder.total_minor ?? paidOrder.subtotal_minor);
    await queueConversionEventTx(tx, {
      accountId, eventName: 'Purchase', source: 'order', sourceId: paidOrder.id, orderId: paidOrder.id,
      contactId: paidOrder.contact_id, value: capiValue(total, paidOrder.currency), currency: paidOrder.currency,
    });
    await queueWebhookTx(tx, accountId, 'order.paid', paidOrder.id, orderWebhookData({
      orderId: paidOrder.id, source: paidOrder.source, externalId: paidOrder.external_id, status: paidOrder.status,
      totalMinor: total, currency: paidOrder.currency, itemCount: paidOrder.item_count,
      contactId: paidOrder.contact_id, conversationId: paidOrder.conversation_id,
    }));
  }
  return true;
}

/** Statuses of an order that was paid and may still owe the difference of an edit. */
const BALANCE_PAYABLE = new Set(['paid', 'partially_shipped', 'dispatched', 'fulfilled']);

/**
 * Credits the balance link of an order edit: the link's reference must be one
 * derived from the order's latest edit, that edit must ask to collect exactly
 * this amount in the order's currency and not be paid yet. The amount is added
 * to what the order has been paid, the receipt and the paid alert are queued,
 * and the edit is marked paid. Anything else returns false and the ordinary
 * plan decides (a payment on a paid order is then surfaced as an exception).
 */
async function creditEditBalanceTx(tx: TenantTransaction, accountId: string, order: OrderLockRow, link: LinkRow, paymentId: string,
  verified: Pick<VerifiedPayment, 'amountMinor' | 'currency'>): Promise<boolean> {
  if (!BALANCE_PAYABLE.has(order.status) || !order.paid_at || verified.currency !== order.currency) return false;
  const [edit] = await tx.$queryRaw<{ id: string; payment_action: string; payment_state: string; difference_minor: bigint | number }[]>`
    SELECT id::text AS id, payment_action, payment_state, difference_minor FROM order_edits
    WHERE account_id=${accountId}::uuid AND order_id=${order.id}::uuid ORDER BY version_after DESC LIMIT 1`;
  if (!edit || edit.payment_action !== 'collect' || edit.payment_state === 'link_paid') return false;
  if (!editBalanceReferences(edit.id).includes(link.reference_id) || minorFromDb(edit.difference_minor) !== verified.amountMinor) return false;
  await tx.$executeRaw`UPDATE orders SET amount_paid_minor=amount_paid_minor + ${BigInt(verified.amountMinor)}
    WHERE account_id=${accountId}::uuid AND id=${order.id}::uuid`;
  await tx.$executeRaw`UPDATE customer_payments SET settlement='settled', order_id=${order.id}::uuid
    WHERE account_id=${accountId}::uuid AND id=${paymentId}::uuid`;
  await tx.$executeRaw`UPDATE order_edits SET payment_state='link_paid', payment_link_id=${link.id}::uuid, failure_code=NULL
    WHERE account_id=${accountId}::uuid AND id=${edit.id}::uuid`;
  await orderEventTx(tx, accountId, order.id, 'payment_captured', { detail: 'edit_balance' });
  await enqueueJobTx(tx, accountId, ISSUE_RECEIPT_JOB, { paymentId }, `receipt:${paymentId}`);
  await notifyPaid(tx, link);
  return true;
}

/**
 * Credits the discounted payment of a cash-on-delivery order (ie-f). The proof is the worker's own cod_prepaid_offers row, matched by
 * the link's reference: it must still be open, say exactly this amount and currency, and have been made for what the order owes now,
 * and no courier may have been booked to collect the cash. The order keeps its total and payment method; the discount stays on the
 * offer. Anything else returns false and the ordinary plan decides (the payment is then surfaced as an exception).
 * Not behind COD_TO_PREPAID_ENABLED: an offer already made is honoured after the switch is turned off.
 */
async function creditCodPrepaidTx(tx: TenantTransaction, accountId: string, order: OrderLockRow, link: LinkRow, paymentId: string,
  verified: Pick<VerifiedPayment, 'amountMinor' | 'currency'>): Promise<boolean> {
  if (order.payment_method !== 'cod' || order.paid_at || order.status !== 'confirmed' || !order.priced_at) return false;
  const offer = await matchingOfferTx(tx, accountId, order.id, link.reference_id, true);
  if (!offer || offer.settledAt) return false;
  const due = orderDue(order);
  if (verified.currency !== order.currency || offer.currency !== order.currency || due !== offer.orderDueMinor
    || offer.discountMinor <= 0 || offer.amountMinor !== due - offer.discountMinor || verified.amountMinor !== offer.amountMinor) return false;
  if (await codShipmentExistsTx(tx, accountId, order.id)) return false;
  await creditOrderTx(tx, { accountId, order, paymentId, amountMinor: verified.amountMinor, link, late: false, actorUserId: null });
  await tx.$executeRaw`UPDATE cod_prepaid_offers SET settled_at=now(), payment_id=${paymentId}::uuid
    WHERE account_id=${accountId}::uuid AND id=${offer.id}::uuid`;
  await orderEventTx(tx, accountId, order.id, 'cod_prepaid_paid');
  return true;
}

async function markException(tx: TenantTransaction, accountId: string, paymentId: string, kind: ExceptionKind,
  subject: { orderId?: string | null; appointmentId?: string | null; linkId?: string | null }, detail?: string): Promise<SettleOutcome> {
  await tx.$executeRaw`UPDATE customer_payments SET settlement='exception' WHERE account_id=${accountId}::uuid AND id=${paymentId}::uuid`;
  await openExceptionTx(tx, {
    accountId, kind, subjectKey: `payment:${paymentId}`, paymentId, orderId: subject.orderId ?? null,
    appointmentId: subject.appointmentId ?? null, paymentLinkId: subject.linkId ?? null, detail: detail ?? null,
  });
  if (subject.orderId) await orderEventTx(tx, accountId, subject.orderId, 'payment_exception', { detail: kind });
  return { kind: 'exception', paymentId, exception: kind };
}

/** Record and settle one verified payment inside the caller's worker transaction. */
export async function settlePaymentTx(tx: TenantTransaction, verified: VerifiedPayment): Promise<SettleOutcome> {
  const accountId = verified.accountId;
  // WhatsApp Pay is Razorpay only; a link payment may also be PayU's (checked against the link's provider below).
  const idPattern = verified.whatsappPayRequestId ? PAYMENT_ID : LINK_PAYMENT_ID;
  if (!idPattern.test(verified.providerPaymentId) || !Number.isSafeInteger(verified.amountMinor) || verified.amountMinor <= 0)
    return { kind: 'skipped', reason: 'invalid_payment' };
  if (verified.status === 'failed') return { kind: 'not_captured', paymentId: null };
  if (Boolean(verified.paymentLinkId) === Boolean(verified.whatsappPayRequestId)) return { kind: 'skipped', reason: 'invalid_payment' };
  if (verified.whatsappPayRequestId) return settleWaPayPaymentTx(tx, verified, verified.whatsappPayRequestId);
  if (!verified.paymentLinkId) return { kind: 'skipped', reason: 'invalid_payment' };
  const link = await selectLink(tx, accountId, { id: verified.paymentLinkId });
  if (!link) return { kind: 'skipped', reason: 'link_not_found' };
  if (!isLinkProviderName(link.provider) || !(link.provider === 'payu' ? PAYU_PAYMENT_ID : PAYMENT_ID).test(verified.providerPaymentId))
    return { kind: 'skipped', reason: 'invalid_payment' };

  // 1. One row per gateway payment, then its lock: the first holder settles, every later caller sees it done.
  await tx.$executeRaw`INSERT INTO customer_payments(account_id,source,provider_payment_id,provider_account_id,payment_link_id,order_id,appointment_id,
      amount_minor,currency,status,method,captured_at)
    VALUES(${accountId}::uuid,${link.provider},${verified.providerPaymentId},${verified.providerAccountId},${link.id}::uuid,${link.order_id}::uuid,
      ${link.appointment_id}::uuid,${BigInt(verified.amountMinor)},${verified.currency},${verified.status},${verified.method},
      ${verified.status === 'captured' ? verified.capturedAt ?? new Date() : null})
    ON CONFLICT (account_id,provider_payment_id) DO NOTHING`;
  const rows = await tx.$queryRaw<PaymentRow[]>`SELECT id::text AS id,status,settlement,amount_minor,currency FROM customer_payments
    WHERE account_id=${accountId}::uuid AND provider_payment_id=${verified.providerPaymentId} FOR UPDATE`;
  const payment = rows[0];
  if (!payment) return { kind: 'skipped', reason: 'not_recorded' };
  if (payment.settlement !== 'pending') return { kind: 'duplicate', paymentId: payment.id };
  if (verified.status !== 'captured') return { kind: 'not_captured', paymentId: payment.id };
  if (payment.status !== 'captured') {
    await tx.$executeRaw`UPDATE customer_payments SET status='captured', method=COALESCE(${verified.method}, method),
      captured_at=COALESCE(captured_at, ${verified.capturedAt ?? new Date()}) WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
  }
  const subject = { orderId: link.order_id, appointmentId: link.appointment_id, linkId: link.id };

  // 2. The link itself: amount and currency as created, and still the connected merchant (E8).
  if (verified.currency !== link.currency) return markException(tx, accountId, payment.id, 'currency_mismatch', subject, 'link_currency');
  if (verified.amountMinor !== minorFromDb(link.amount_minor)) return markException(tx, accountId, payment.id, 'amount_mismatch', subject, 'link_amount');
  if (link.provider_key_id) {
    const keys = await tx.$queryRaw<{ key_id: string }[]>`SELECT key_id FROM payment_providers WHERE account_id=${accountId}::uuid AND provider=${link.provider}`;
    if (keys[0]?.key_id !== link.provider_key_id) return markException(tx, accountId, payment.id, 'merchant_changed', subject, 'key_changed');
  }

  // 3. The subject, under its row lock.
  if (link.order_id) {
    const order = await lockOrderTx(tx, accountId, link.order_id);
    if (!order) return markException(tx, accountId, payment.id, 'payment_on_closed_order', { ...subject, orderId: null }, 'order_missing');
    // The balance link of an order edit (a paid order whose total went up): credited as the difference, nothing else moves.
    if (await creditEditBalanceTx(tx, accountId, order, link, payment.id, verified)) return { kind: 'settled', paymentId: payment.id };
    // The discounted payment of a cash-on-delivery order that took a pay-now offer.
    if (await creditCodPrepaidTx(tx, accountId, order, link, payment.id, verified)) return { kind: 'settled', paymentId: payment.id };
    const plan = orderSettlementPlan(order, verified);
    if (plan !== 'credit' && plan !== 'late') return markException(tx, accountId, payment.id, plan, subject);
    const credited = await creditOrderTx(tx, { accountId, order, paymentId: payment.id, amountMinor: verified.amountMinor, link, late: plan === 'late', actorUserId: null });
    if (!credited) {
      // Paid after the hold expired and the stock is gone: never fulfilled silently (E9).
      await tx.$executeRaw`UPDATE orders SET status='payment_review' WHERE account_id=${accountId}::uuid AND id=${order.id}::uuid`;
      return markException(tx, accountId, payment.id, 'late_payment_no_stock', subject);
    }
    return { kind: 'settled', paymentId: payment.id };
  }

  if (link.appointment_id) {
    const appts = await tx.$queryRaw<{ status: string; payment_status: string; price_minor: bigint | number | null; currency: string | null }[]>`
      SELECT status,payment_status,price_minor,currency FROM appointments
      WHERE account_id=${accountId}::uuid AND id=${link.appointment_id}::uuid FOR UPDATE`;
    const appt = appts[0];
    if (!appt) return markException(tx, accountId, payment.id, 'payment_on_closed_order', { ...subject, appointmentId: null }, 'appointment_missing');
    if (appt.payment_status === 'paid' || appt.payment_status === 'refunded') return markException(tx, accountId, payment.id, 'duplicate_payment', subject);
    if (appt.currency !== verified.currency) return markException(tx, accountId, payment.id, 'currency_mismatch', subject, 'appointment_currency');
    if (minorFromDb(appt.price_minor) !== verified.amountMinor) return markException(tx, accountId, payment.id, 'amount_mismatch', subject, 'appointment_price');
    const outcome = await confirmPaidHoldTx(tx, {
      accountId, appointmentId: link.appointment_id, paymentId: payment.id, amountMinor: verified.amountMinor, currency: verified.currency,
    });
    if (outcome.kind === 'slot_lost') return markException(tx, accountId, payment.id, 'late_payment_slot_lost', subject);
    if (outcome.kind === 'not_payable') {
      // T6 outcome mapping: only 'confirmed' (or a replay) settles the payment.
      const kind: ExceptionKind = outcome.reason === 'duplicate_payment' || outcome.reason === 'amount_mismatch' || outcome.reason === 'currency_mismatch'
        ? outcome.reason : 'payment_on_closed_order';
      return markException(tx, accountId, payment.id, kind, subject, outcome.reason);
    }
    if (outcome.kind === 'already_confirmed') return { kind: 'duplicate', paymentId: payment.id };
    await tx.$executeRaw`UPDATE customer_payments SET settlement='settled' WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
    await enqueueJobTx(tx, accountId, ISSUE_RECEIPT_JOB, { paymentId: payment.id }, `receipt:${payment.id}`);
    await notifyPaid(tx, link);
    await queuePurchase(tx, accountId, link, null);
    await queuePaidWebhooksTx(tx, accountId, link, null);
    return { kind: 'settled', paymentId: payment.id };
  }

  // A plain link: counted in collections, credits nothing (its alerts went out with the link's paid status).
  await tx.$executeRaw`UPDATE customer_payments SET settlement='unattached' WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
  return { kind: 'unattached', paymentId: payment.id };
}

export const WA_PAY_ORDER_STATUS_JOB = 'payments.whatsapp_pay_order_status';

interface WaPaySettleRow {
  id: string;
  account_id: string;
  status: string;
  amount_minor: bigint | number;
  currency: string;
  provider_key_id: string | null;
  provider_payment_id: string | null;
  order_id: string | null;
  appointment_id: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  created_by: string | null;
  reference_id: string;
}

/**
 * A verified payment for a WhatsApp Pay request (v2.1-b). Recorded once per
 * provider payment id; the request is checked under its row lock (amount,
 * currency 'INR', the connected merchant), then marked paid with its chip, the
 * paid alert and the 'processing' order status queued once, and finally the
 * order or appointment it carries is credited as a link's would be. The
 * whatsapp_pay.paid deliveries (ids and amounts only) are queued in this
 * transaction, once per request and endpoint; no payment_link.paid here.
 */
async function settleWaPayPaymentTx(tx: TenantTransaction, verified: VerifiedPayment, requestId: string): Promise<SettleOutcome> {
  const accountId = verified.accountId;
  const found = await tx.$queryRaw<{ order_id: string | null; appointment_id: string | null }[]>`
    SELECT order_id::text AS order_id, appointment_id::text AS appointment_id FROM whatsapp_pay_requests
    WHERE account_id=${accountId}::uuid AND id=${requestId}::uuid`;
  if (!found[0]) return { kind: 'skipped', reason: 'request_not_found' };

  // 1. One row per gateway payment, then its lock.
  await tx.$executeRaw`INSERT INTO customer_payments(account_id,source,provider_payment_id,provider_account_id,payment_link_id,whatsapp_pay_request_id,
      order_id,appointment_id,amount_minor,currency,status,method,captured_at)
    VALUES(${accountId}::uuid,'razorpay',${verified.providerPaymentId},${verified.providerAccountId},NULL,${requestId}::uuid,
      ${found[0].order_id}::uuid,${found[0].appointment_id}::uuid,${BigInt(verified.amountMinor)},${verified.currency},${verified.status},${verified.method},
      ${verified.status === 'captured' ? verified.capturedAt ?? new Date() : null})
    ON CONFLICT (account_id,provider_payment_id) DO NOTHING`;
  const rows = await tx.$queryRaw<PaymentRow[]>`SELECT id::text AS id,status,settlement,amount_minor,currency FROM customer_payments
    WHERE account_id=${accountId}::uuid AND provider_payment_id=${verified.providerPaymentId} FOR UPDATE`;
  const payment = rows[0];
  if (!payment) return { kind: 'skipped', reason: 'not_recorded' };
  if (payment.settlement !== 'pending') return { kind: 'duplicate', paymentId: payment.id };
  if (verified.status !== 'captured') return { kind: 'not_captured', paymentId: payment.id };
  if (payment.status !== 'captured') {
    await tx.$executeRaw`UPDATE customer_payments SET status='captured', method=COALESCE(${verified.method}, method),
      captured_at=COALESCE(captured_at, ${verified.capturedAt ?? new Date()}) WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
  }

  // 2. The request, under its row lock.
  const requests = await tx.$queryRaw<WaPaySettleRow[]>`SELECT id::text AS id,account_id::text AS account_id,status,amount_minor,currency,
      provider_key_id,provider_payment_id,order_id::text AS order_id,appointment_id::text AS appointment_id,
      conversation_id::text AS conversation_id,contact_id::text AS contact_id,created_by::text AS created_by,reference_id
    FROM whatsapp_pay_requests WHERE account_id=${accountId}::uuid AND id=${requestId}::uuid FOR UPDATE`;
  const request = requests[0];
  if (!request) return { kind: 'skipped', reason: 'request_not_found' };
  const subject = { orderId: request.order_id, appointmentId: request.appointment_id, linkId: null };
  if (request.status === 'paid' && request.provider_payment_id && request.provider_payment_id !== verified.providerPaymentId) {
    return markException(tx, accountId, payment.id, 'duplicate_payment', subject, 'request_already_paid');
  }
  const review = async (kind: ExceptionKind, detail: string) => {
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET failure_code='payment_review', last_event_at=now()
      WHERE account_id=${accountId}::uuid AND id=${request.id}::uuid AND status<>'paid'`;
    return markException(tx, accountId, payment.id, kind, subject, detail);
  };
  if (verified.currency !== 'INR' || verified.currency !== request.currency) return review('currency_mismatch', 'request_currency');
  if (verified.amountMinor !== minorFromDb(request.amount_minor)) return review('amount_mismatch', 'request_amount');
  if (request.provider_key_id) {
    const keys = await tx.$queryRaw<{ key_id: string }[]>`SELECT key_id FROM payment_providers WHERE account_id=${accountId}::uuid AND provider='razorpay'`;
    if (keys[0]?.key_id !== request.provider_key_id) return review('merchant_changed', 'key_changed');
  }

  // 3. Paid: the money was received, whatever the subject below makes of it.
  const [paid] = await tx.$queryRaw<{ paid_at: Date }[]>`UPDATE whatsapp_pay_requests SET status='paid', paid_at=COALESCE(paid_at, now()),
      provider_payment_id=${verified.providerPaymentId}, provider_order_id=${verified.providerOrderId ?? null}, failure_code=NULL, last_event_at=now()
    WHERE account_id=${accountId}::uuid AND id=${request.id}::uuid RETURNING paid_at`;
  await setPayBubbleStatusTx(tx, accountId, request.id, 'paid');
  await queuePayRequestResumeTx(tx, accountId, request.id);
  await notifyPaid(tx, request, { dedupeKey: `wapay:${request.id}:paid`, bodyKey: 'paidInChatBody' });
  await queueWebhookTx(tx, accountId, 'whatsapp_pay.paid', request.id, {
    whatsapp_pay_request_id: request.id, reference_id: request.reference_id, amount_minor: verified.amountMinor, currency: verified.currency,
    order_id: request.order_id, appointment_id: request.appointment_id, contact_id: request.contact_id, conversation_id: request.conversation_id,
    paid_at: new Date(paid.paid_at).toISOString(),
  });
  await enqueueJobTx(tx, accountId, WA_PAY_ORDER_STATUS_JOB, { requestId: request.id, status: 'processing' }, `wapay-status:${request.id}:processing`);

  // 4. The subject, under its row lock.
  if (request.order_id) {
    const order = await lockOrderTx(tx, accountId, request.order_id);
    if (!order) return markException(tx, accountId, payment.id, 'payment_on_closed_order', { ...subject, orderId: null }, 'order_missing');
    const plan = orderSettlementPlan(order, verified);
    if (plan !== 'credit' && plan !== 'late') return markException(tx, accountId, payment.id, plan, subject);
    const credited = await creditOrderTx(tx, { accountId, order, paymentId: payment.id, amountMinor: verified.amountMinor, link: null, late: plan === 'late', actorUserId: null });
    if (!credited) {
      await tx.$executeRaw`UPDATE orders SET status='payment_review' WHERE account_id=${accountId}::uuid AND id=${order.id}::uuid`;
      return markException(tx, accountId, payment.id, 'late_payment_no_stock', subject);
    }
    return { kind: 'settled', paymentId: payment.id };
  }

  if (request.appointment_id) {
    const appts = await tx.$queryRaw<{ status: string; payment_status: string; price_minor: bigint | number | null; currency: string | null }[]>`
      SELECT status,payment_status,price_minor,currency FROM appointments
      WHERE account_id=${accountId}::uuid AND id=${request.appointment_id}::uuid FOR UPDATE`;
    const appt = appts[0];
    if (!appt) return markException(tx, accountId, payment.id, 'payment_on_closed_order', { ...subject, appointmentId: null }, 'appointment_missing');
    if (appt.payment_status === 'paid' || appt.payment_status === 'refunded') return markException(tx, accountId, payment.id, 'duplicate_payment', subject);
    if (appt.currency !== verified.currency) return markException(tx, accountId, payment.id, 'currency_mismatch', subject, 'appointment_currency');
    if (minorFromDb(appt.price_minor) !== verified.amountMinor) return markException(tx, accountId, payment.id, 'amount_mismatch', subject, 'appointment_price');
    const outcome = await confirmPaidHoldTx(tx, {
      accountId, appointmentId: request.appointment_id, paymentId: payment.id, amountMinor: verified.amountMinor, currency: verified.currency,
    });
    if (outcome.kind === 'slot_lost') return markException(tx, accountId, payment.id, 'late_payment_slot_lost', subject);
    if (outcome.kind === 'not_payable') {
      const kind: ExceptionKind = outcome.reason === 'duplicate_payment' || outcome.reason === 'amount_mismatch' || outcome.reason === 'currency_mismatch'
        ? outcome.reason : 'payment_on_closed_order';
      return markException(tx, accountId, payment.id, kind, subject, outcome.reason);
    }
    if (outcome.kind === 'already_confirmed') return { kind: 'duplicate', paymentId: payment.id };
    await tx.$executeRaw`UPDATE customer_payments SET settlement='settled' WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
    await enqueueJobTx(tx, accountId, ISSUE_RECEIPT_JOB, { paymentId: payment.id }, `receipt:${payment.id}`);
    return { kind: 'settled', paymentId: payment.id };
  }

  // A plain request: counted in collections, credits nothing.
  await tx.$executeRaw`UPDATE customer_payments SET settlement='unattached' WHERE account_id=${accountId}::uuid AND id=${payment.id}::uuid`;
  return { kind: 'unattached', paymentId: payment.id };
}

/**
 * A verified paid event for one of our reference prefixes with no row in this workspace: surfaced, never credited.
 * `providerLinkId` is a Razorpay plink_ id, or 'payu:<txnid>' for PayU (v1.5-h).
 */
export async function openUnmatchedLinkException(accountId: string, providerLinkId: string): Promise<void> {
  let subject: string;
  if (/^plink_[A-Za-z0-9]{1,40}$/.test(providerLinkId)) subject = providerLinkId;
  else if (/^payu:[A-Za-z0-9_.-]{1,100}$/.test(providerLinkId)) {
    const txnid = providerLinkId.slice(5);
    // subject_key allows [A-Za-z0-9_-]{1,64} after the prefix: a longer or dotted txnid is hashed.
    subject = /^[A-Za-z0-9_-]{1,59}$/.test(txnid) ? `payu_${txnid}` : `payu_${createHash('sha256').update(txnid).digest('hex').slice(0, 40)}`;
  } else return;
  await worker(accountId, (tx) => openExceptionTx(tx, { accountId, kind: 'payment_unmatched', subjectKey: `link:${subject}`, detail: 'no_link_row' }));
}
