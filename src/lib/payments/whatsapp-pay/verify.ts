/**
 * Verified settlement of a WhatsApp Pay request (v2.1-b). Two proofs, both
 * fetched outside any transaction, before anything is credited:
 *  1. Meta's payment lookup for the request's own reference (status, amount,
 *     currency and the one successful transaction), with the sending number's token.
 *  2. Razorpay's payment, fetched with the tenant's own keys (never with keys
 *     other than those the request was created under), bound to the reference
 *     through its notes or its order's receipt / notes.
 * Then settlePaymentTx records it once per provider payment id. Anything that
 * does not match opens a payment exception (subject wapay:<id>) and credits
 * nothing. A paid request is never moved back: every other transition here
 * carries `status <> 'paid'`.
 *
 * Not gated by WHATSAPP_PAY_ENABLED (already-sent requests still settle).
 * Throws on a provider or connection failure so a job retries; the sweep's
 * back-off covers a permanent refusal. Logs: request id and codes only.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPaymentStatus, type MetaPaymentLookup } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { openExceptionTx, type ExceptionKind } from '../ledger';
import { loadRazorpaySecrets, PaymentProviderError } from '../providers';
import { fetchOrder, fetchPayment, isCaptured, ORDER_ID, PAYMENT_ID, RazorpayError, type RazorpayCredentials } from '../razorpay';
import { settlePaymentTx, type SettleOutcome, type VerifiedPayment } from '../settle';
import { queuePayRequestResumeTx, selectPayMoneyRow, setPayBubbleStatusTx, type WaPayMoneyRow } from './requests';
import { resumePayRequestFlow } from './system';

export type WaPayVerifyOutcome =
  | SettleOutcome
  | { kind: 'in_progress' }
  | { kind: 'expired' }
  | { kind: 'review'; detail: string };

/** An unpaid 'sent' request is marked expired this long after its expiry (Meta's lookup still says no attempt). */
const EXPIRY_GRACE_MS = 5 * 60_000;

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

async function openWaPayException(accountId: string, kind: ExceptionKind, subjectKey: string, detail: string,
  ids: { requestId: string; orderId?: string | null; appointmentId?: string | null }): Promise<{ kind: 'review'; detail: string }> {
  await worker(accountId, async (tx) => {
    await openExceptionTx(tx, {
      accountId, kind, subjectKey, detail, orderId: ids.orderId ?? null, appointmentId: ids.appointmentId ?? null,
    });
    // Under review: the sweep skips it (no repeated exception or alert after an admin resolves it); re-check and
    // a new webhook event still verify it.
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET failure_code='payment_review', reconcile_checked_at=now(), last_event_at=now()
      WHERE account_id=${accountId}::uuid AND id=${ids.requestId}::uuid AND status<>'paid'`;
  });
  console.warn('[whatsapp-pay] payment needs review', { request: subjectKey, code: detail });
  return { kind: 'review', detail };
}

type AttemptPatch =
  | { kind: 'checked' }
  | { kind: 'attempt_failed' }
  | { kind: 'expired' };

/**
 * Stamps a lookup on a request: always reconcile_checked_at; a failed attempt
 * also sets failure_code and the 'failed' chip (still 'sent': the customer may
 * retry); an expired unpaid request becomes 'expired' (an unclear one only when a flow, order or booking waits on it:
 * an agent's own stays for review). A paid row is never touched.
 * Returns true when the row changed status or failure code.
 */
async function markAttempt(accountId: string, id: string, patch: AttemptPatch): Promise<boolean> {
  return worker(accountId, async (tx) => {
    if (patch.kind === 'checked') {
      await tx.$executeRaw`UPDATE whatsapp_pay_requests SET reconcile_checked_at=now()
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status<>'paid'`;
      return false;
    }
    if (patch.kind === 'attempt_failed') {
      const n = await tx.$executeRaw`UPDATE whatsapp_pay_requests SET reconcile_checked_at=now(), failure_code='attempt_failed', last_event_at=now()
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='sent' AND failure_code IS DISTINCT FROM 'attempt_failed'`;
      if (n) await setPayBubbleStatusTx(tx, accountId, id, 'failed');
      return n > 0;
    }
    const n = await tx.$executeRaw`UPDATE whatsapp_pay_requests SET reconcile_checked_at=now(), status='expired', last_event_at=now()
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid
        AND (status='sent' OR (status IN ('unknown','claimed') AND (flow_run_id IS NOT NULL OR order_id IS NOT NULL OR appointment_id IS NOT NULL)))
        AND expires_at IS NOT NULL AND expires_at < now() - (${EXPIRY_GRACE_MS}::int * interval '1 millisecond')`;
    if (n) {
      await setPayBubbleStatusTx(tx, accountId, id, 'expired');
      await queuePayRequestResumeTx(tx, accountId, id);
    }
    return n > 0;
  });
}

/** The number the request was sent from, or null when it was removed or disconnected. */
async function sendingNumber(accountId: string, row: WaPayMoneyRow): Promise<{ phoneNumberId: string; accessToken: string } | null> {
  if (!row.whatsapp_config_id) return null;
  const number = await worker(accountId, async (tx) => {
    try {
      return await getNumberConfig(tx, accountId, row.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return null;
      throw error;
    }
  });
  if (!number || isNumberDisconnected(number) || !number.phone_number_id || !number.access_token) return null;
  return { phoneNumberId: number.phone_number_id, accessToken: decrypt(number.access_token) };
}

/** Reference binding (proof 2): the payment's notes, or its order's receipt or notes, carry our reference. */
async function referenceProven(creds: RazorpayCredentials, orderId: string | null, notesReference: string | null, reference: string): Promise<boolean> {
  if (notesReference === reference) return true;
  if (!orderId) return false;
  try {
    const order = await fetchOrder({ ...creds, id: orderId });
    return order.receipt === reference || order.notesReference === reference;
  } catch (error) {
    if (error instanceof RazorpayError && error.reason === 'not_found') return false;
    throw error;
  }
}

/**
 * Looks one request up at Meta and Razorpay and settles it when both prove a
 * captured payment for exactly this request. Idempotent and safe to run
 * concurrently (webhook job, re-check, cancel, sweep).
 */
export async function verifyAndSettleWaPay(accountId: string, requestId: string,
  hint: { hint?: string; throwOnResumeFailure?: boolean } = {}): Promise<WaPayVerifyOutcome> {
  const outcome = await verifyAndSettleWaPayInner(accountId, requestId, hint);
  // A flow step waiting on this request continues once the money outcome is stored (webhook job, re-check, cancel, sweep).
  await resumePayRequestFlow(accountId, requestId, { throwOnFailure: hint.throwOnResumeFailure });
  return outcome;
}

async function verifyAndSettleWaPayInner(accountId: string, requestId: string, hint: { hint?: string }): Promise<WaPayVerifyOutcome> {
  // a. The row, any status: a payment for a cancelled, expired or unclear request still settles.
  const row = await worker(accountId, (tx) => selectPayMoneyRow(tx, accountId, { id: requestId }));
  if (!row) return { kind: 'skipped', reason: 'not_found' };
  const subject = `wapay:${row.id}`;
  const ids = { requestId: row.id, orderId: row.order_id, appointmentId: row.appointment_id };
  if (row.status === 'paid') {
    const settled = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM customer_payments
      WHERE account_id=${accountId}::uuid AND whatsapp_pay_request_id=${row.id}::uuid AND settlement<>'pending' LIMIT 1`);
    if (settled[0]) return { kind: 'duplicate', paymentId: settled[0].id };
  }

  // b. The sending number.
  const number = await sendingNumber(accountId, row);
  if (!number) {
    if (hint.hint === 'captured') return openWaPayException(accountId, 'payment_unmatched', subject, 'number_removed', ids);
    return { kind: 'skipped', reason: 'number_removed' };
  }

  // c. Proof 1: Meta's lookup for this reference.
  const lookup: MetaPaymentLookup | null = await getPaymentStatus({
    phoneNumberId: number.phoneNumberId, accessToken: number.accessToken, configurationName: row.configuration_name, referenceId: row.reference_id,
  });
  if (!lookup || lookup.referenceId !== row.reference_id) {
    // Meta knows no payment for this reference: only a captured event makes that a mismatch to review.
    if (hint.hint === 'captured') return openWaPayException(accountId, 'payment_unmatched', subject, 'reference_mismatch', ids);
    // A send whose outcome is unknown, that Meta knows nothing of: closed once it is past its expiry when a flow step,
    // order or booking waits on it, so it no longer holds that up. An agent's own request stays for review. A late capture still settles.
    if (row.status !== 'sent' && await markAttempt(accountId, row.id, { kind: 'expired' })) return { kind: 'expired' };
    await markAttempt(accountId, row.id, { kind: 'checked' });
    return { kind: 'not_captured', paymentId: null };
  }
  if (lookup.status === 'unknown') {
    // A lookup status we do not recognise: never expire on it, and report it as in progress so a cancel waits.
    await markAttempt(accountId, row.id, { kind: 'checked' });
    return { kind: 'in_progress' };
  }
  if (lookup.status !== 'captured') {
    const states = new Set(lookup.transactions.map((t) => t.status));
    if (states.has('pending') || states.has('success')) {
      await markAttempt(accountId, row.id, { kind: 'checked' });
      return { kind: 'in_progress' };
    }
    if (states.has('failed')) {
      await markAttempt(accountId, row.id, { kind: 'attempt_failed' });
      return { kind: 'not_captured', paymentId: null };
    }
    if (await markAttempt(accountId, row.id, { kind: 'expired' })) return { kind: 'expired' };
    await markAttempt(accountId, row.id, { kind: 'checked' });
    return { kind: 'not_captured', paymentId: null };
  }
  const success = lookup.transactions.filter((t) => t.status === 'success');
  const transaction = success.length === 1 ? success[0] : null;
  const paymentId = transaction?.paymentId && PAYMENT_ID.test(transaction.paymentId) ? transaction.paymentId
    : transaction?.orderId && PAYMENT_ID.test(transaction.orderId) ? transaction.orderId : null;
  if (!transaction || !paymentId) return openWaPayException(accountId, 'payment_unmatched', subject, 'no_payment_id', ids);
  if (lookup.amountMinor !== Number(row.amount_minor)) return openWaPayException(accountId, 'amount_mismatch', subject, 'meta_amount', ids);
  if (lookup.currency !== 'INR') return openWaPayException(accountId, 'currency_mismatch', subject, 'meta_currency', ids);
  const metaOrderId = transaction.orderId && ORDER_ID.test(transaction.orderId) ? transaction.orderId : null;

  // d. The tenant's keys: never fetch a request made under other keys with the keys connected now.
  let secrets;
  try {
    secrets = await loadRazorpaySecrets(accountId);
  } catch (error) {
    if (error instanceof PaymentProviderError) return openWaPayException(accountId, 'merchant_changed', subject, 'not_connected', ids);
    throw error;
  }
  if (row.provider_key_id && row.provider_key_id !== secrets.keyId) {
    return openWaPayException(accountId, 'merchant_changed', subject, 'key_changed', ids);
  }
  const creds = { keyId: secrets.keyId, keySecret: secrets.keySecret };

  // e. Proof 2: the payment itself at Razorpay, bound to this reference.
  let payment;
  try {
    payment = await fetchPayment({ ...creds, id: paymentId });
  } catch (error) {
    if (error instanceof RazorpayError && error.reason === 'not_found') {
      return openWaPayException(accountId, 'payment_unmatched', subject, 'payment_not_found', ids);
    }
    throw error;
  }
  if (!isCaptured(payment) || payment.amountMinor <= 0) {
    // Meta already reports it captured: Razorpay is catching up, so this is in progress (a cancel must wait).
    await markAttempt(accountId, row.id, { kind: 'checked' });
    return { kind: 'in_progress' };
  }
  if (metaOrderId && payment.orderId && metaOrderId !== payment.orderId) {
    return openWaPayException(accountId, 'payment_unmatched', subject, 'order_mismatch', ids);
  }
  if (!(await referenceProven(creds, payment.orderId, payment.notesReference, row.reference_id))) {
    return openWaPayException(accountId, 'payment_unmatched', subject, 'reference_unproven', ids);
  }

  // f. Settle once (amount and currency against the request are checked under its lock).
  const verified: VerifiedPayment = {
    accountId, paymentLinkId: null, whatsappPayRequestId: row.id, providerPaymentId: payment.id, providerKeyId: row.provider_key_id,
    providerAccountId: null, amountMinor: payment.amountMinor, currency: payment.currency, status: 'captured', method: payment.method,
    capturedAt: payment.createdAt ? new Date(payment.createdAt * 1000) : null, providerOrderId: payment.orderId ?? metaOrderId,
  };
  const outcome = await worker(accountId, (tx) => settlePaymentTx(tx, verified));
  if (payment.amountRefundedMinor > 0 && 'paymentId' in outcome && outcome.paymentId) {
    const { syncProviderRefunds } = await import('../refunds');
    await syncProviderRefunds(accountId, payment.id);
  }
  return outcome;
}
