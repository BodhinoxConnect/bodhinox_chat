/**
 * WhatsApp Pay order status messages, re-check and cancel (v2.1-b).
 *
 * Each order_status (processing, shipped, completed, canceled) is sent at most
 * once per request through an outbound intent (dispatchOnce): a refusal is
 * recorded and not retried, an unclear outcome is never re-sent. Meta reports a
 * bad transition asynchronously (2046 / 2047) on the stored thread message.
 * 'completed' and 'canceled' are final. Sent from the number and address of
 * the request's conversation; the 24-hour window is Meta's call.
 *
 * The job and these functions are not gated by WHATSAPP_PAY_ENABLED (the
 * routes are). Logs: request id and codes only.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { agentSenderId } from '@/lib/whatsapp/agent-attribution';
import { MetaApiError, sendOrderStatusMessage } from '@/lib/whatsapp/meta-api';
import { auditTx, UUID } from '../ledger';
import { RazorpayError } from '../razorpay';
import { WA_PAY_ORDER_STATUS_JOB } from '../settle';
import { loadPayInChatFacts } from './eligibility';
import { WhatsAppPayError } from './errors';
import { queuePayRequestResumeTx, selectPayMoneyRow, sendToVariants, setPayBubbleStatusTx, toView, type WaPayRequestView } from './requests';
import { resumePayRequestFlow } from './system';
import { verifyAndSettleWaPay } from './verify';

export { WA_PAY_ORDER_STATUS_JOB };

export const ORDER_STATUSES = ['processing', 'shipped', 'completed', 'canceled'] as const;
export type PayOrderStatus = (typeof ORDER_STATUSES)[number];
const TERMINAL = new Set(['completed', 'canceled']);

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

const cancellableStatuses = (unclear?: boolean): string[] => (unclear ? ['sent', 'unknown', 'claimed'] : ['sent']);

/** A refusal that never reached Meta, or Meta's 4xx: recorded on the intent, never retried. */
function isRejection(error: unknown): boolean {
  if (error instanceof MetaApiError) return error.httpStatus >= 400 && error.httpStatus < 500;
  return error instanceof Error && (error.name === 'NoNumberError' || error.name === 'StagingSendRefusedError');
}

/**
 * Sends one order status for a request, once. 'skipped' when it may not be sent
 * (already sent, after a final status, the request not paid, or for 'canceled'
 * not waiting for payment, a blocked contact except for 'canceled', or no number or address); 'rejected' for Meta's
 * refusal; 'uncertain' when the outcome is unknown (never re-sent).
 * 'canceled' also cancels the request (worker transaction, with its audit row);
 * with `unclear` it may also cancel one whose own send was never confirmed.
 */
export async function sendPayOrderStatus(accountId: string, requestId: string, status: PayOrderStatus,
  opts: { actorUserId?: string | null; retryRejected?: boolean; unclear?: boolean } = {}): Promise<'sent' | 'skipped' | 'rejected' | 'uncertain'> {
  const cancellable: string[] = cancellableStatuses(opts.unclear);
  const prepared = await worker(accountId, async (tx) => {
    const row = await selectPayMoneyRow(tx, accountId, { id: requestId });
    if (!row || !row.conversation_id) return null;
    if (row.order_status === status || (row.order_status && TERMINAL.has(row.order_status))) return null;
    if (status === 'canceled' ? !cancellable.includes(row.status) : row.status !== 'paid') return null;
    const loaded = await loadPayInChatFacts(tx, accountId, row.conversation_id);
    const send = loaded?.send ?? null;
    // A blocked contact gets no status messages; an agent may still cancel the request it holds.
    if (status !== 'canceled' && loaded?.facts.blocked) return null;
    // The status goes from the number the bubble went from, never another one.
    if (!send || send.configId !== row.whatsapp_config_id) return null;
    return { row, send };
  });
  if (!prepared) return 'skipped';
  const { row, send } = prepared;
  const bodyText = getT('Validation.payments')(`wp_status_${status}`);

  let wamid: string;
  try {
    const result = await dispatchOnce(accountId, `whatsapp-pay:${row.id}:order-status:${status}`, () => sendToVariants(send, (to, accessToken) =>
      sendOrderStatusMessage({ phoneNumberId: send.phoneNumberId, accessToken, to, referenceId: row.reference_id, status, bodyText })),
    { retryRejected: opts.retryRejected === true });
    wamid = result.messageId;
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      if (status === 'canceled') {
        await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_pay_requests SET failure_code='cancel_unknown'
          WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status=ANY(${cancellable}::text[])`);
      }
      console.warn('[whatsapp-pay] order status outcome unknown', { request: row.id, code: `uncertain_${status}` });
      return 'uncertain';
    }
    if (isRejection(error)) {
      const code = error instanceof MetaApiError ? `meta_${error.code ?? error.httpStatus}` : 'not_sent';
      console.warn('[whatsapp-pay] order status rejected', { request: row.id, code });
      return 'rejected';
    }
    throw error;
  }

  const cancelled = await worker(accountId, async (tx) => {
    let moved = 0;
    if (status === 'canceled') {
      // Only a request still waiting: one settled meanwhile keeps its order status open for 'processing' and later ones.
      moved = await tx.$executeRaw`UPDATE whatsapp_pay_requests SET status='cancelled', order_status='canceled', failure_code=NULL, last_event_at=now()
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status=ANY(${cancellable}::text[])`;
      if (moved) {
        await setPayBubbleStatusTx(tx, accountId, row.id, 'cancelled');
        await queuePayRequestResumeTx(tx, accountId, row.id);
        await auditTx(tx, accountId, opts.actorUserId ?? null, 'whatsapp_pay.cancelled', row.id);
      }
    } else {
      await tx.$executeRaw`UPDATE whatsapp_pay_requests SET order_status=${status}, last_event_at=now()
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid
          AND (order_status IS NULL OR order_status NOT IN ('completed','canceled'))`;
    }
    const agent = opts.actorUserId ? 'agent' : 'bot';
    await tx.$executeRaw`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,message_id,status)
      VALUES(${accountId}::uuid,${row.conversation_id}::uuid,${agent},${agentSenderId(agent, opts.actorUserId)}::uuid,'text',${bodyText},${wamid},'sent')
      ON CONFLICT(conversation_id,message_id) DO NOTHING`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${bodyText},last_message_at=NOW(),updated_at=NOW()
      WHERE account_id=${accountId}::uuid AND id=${row.conversation_id}::uuid`;
    return moved > 0;
  });
  // A flow waiting on it continues at its expired port.
  if (cancelled) await resumePayRequestFlow(accountId, row.id);
  return 'sent';
}

/** Job payments.whatsapp_pay_order_status. Never throws for a refusal or an unclear send, so nothing is re-sent. */
export async function handlePayOrderStatusJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const requestId = typeof payload.requestId === 'string' && UUID.test(payload.requestId) ? payload.requestId : null;
  const status = ORDER_STATUSES.find((s) => s === payload.status) ?? null;
  if (!requestId || !status) throw new Error('Invalid WhatsApp Pay order status job contract');
  await sendPayOrderStatus(accountId, requestId, status);
}

/** A failure to reach Meta or Razorpay (the caller answers 502), as opposed to a bug. */
function isProviderFailure(error: unknown): boolean {
  if (error instanceof MetaApiError || error instanceof RazorpayError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  // fetch's own network error only; any other TypeError is a bug and goes to the normal 500 path.
  return error instanceof TypeError && (error.message === 'fetch failed' || error.cause !== undefined);
}

async function verifyOrUnavailable(accountId: string, requestId: string) {
  try {
    return await verifyAndSettleWaPay(accountId, requestId);
  } catch (error) {
    if (!isProviderFailure(error)) throw error;
    console.warn('[whatsapp-pay] provider unavailable', { request: requestId, code: 'provider_unavailable' });
    throw new WhatsAppPayError('provider_unavailable');
  }
}

async function loadView(accountId: string, requestId: string): Promise<{ view: WaPayRequestView; status: string; failure: string | null } | null> {
  const row = await worker(accountId, (tx) => selectPayMoneyRow(tx, accountId, { id: requestId }));
  return row ? { view: toView(row), status: row.status, failure: row.failure_code } : null;
}

/** Re-check: Meta's lookup and Razorpay now, settling when both prove it paid. */
export async function recheckPayRequest(accountId: string, requestId: string): Promise<{ request: WaPayRequestView; changed: boolean }> {
  const before = await loadView(accountId, requestId);
  if (!before) throw new WhatsAppPayError('not_found');
  await verifyOrUnavailable(accountId, requestId);
  const after = await loadView(accountId, requestId);
  if (!after) throw new WhatsAppPayError('not_found');
  return { request: after.view, changed: after.status !== before.status || after.failure !== before.failure };
}

/**
 * Cancel a request still waiting for payment: first verifies it (a paid one
 * settles instead, cancelled false), refuses while a payment attempt is in
 * progress, then sends order_status 'canceled' once. Meta's refusal leaves the
 * row unchanged; an unclear send marks it cancel_unknown and is never re-sent.
 * `userId` is null when the system cancels it (its order or booking closed).
 * `unclear` (checkout's way out, system.ts closePayInChat) also takes a request
 * whose send was never confirmed: once Meta accepts the cancel it cannot be paid,
 * whether or not the bubble arrived.
 */
export async function cancelPayRequest(accountId: string, userId: string | null, requestId: string,
  opts: { unclear?: boolean } = {}): Promise<{ request: WaPayRequestView; cancelled: boolean }> {
  const before = await loadView(accountId, requestId);
  if (!before) throw new WhatsAppPayError('not_found');
  const cancellable = cancellableStatuses(opts.unclear);
  if (!cancellable.includes(before.status)) throw new WhatsAppPayError('not_cancellable');
  const outcome = await verifyOrUnavailable(accountId, requestId);
  if (outcome.kind === 'in_progress') throw new WhatsAppPayError('payment_in_progress');
  const checked = await loadView(accountId, requestId);
  if (!checked) throw new WhatsAppPayError('not_found');
  if (checked.status === 'paid') return { request: checked.view, cancelled: false };
  // Meta reported a payment that is under review (an exception is open): cancelling would contradict it.
  if (outcome.kind === 'review' || outcome.kind === 'exception' || !cancellable.includes(checked.status)) throw new WhatsAppPayError('not_cancellable');
  const sent = await sendPayOrderStatus(accountId, requestId, 'canceled', { actorUserId: userId, retryRejected: true, unclear: opts.unclear });
  if (sent === 'rejected') throw new WhatsAppPayError('cancel_rejected');
  if (sent === 'uncertain') throw new WhatsAppPayError('cancel_uncertain');
  if (sent === 'skipped') throw new WhatsAppPayError('not_cancellable');
  const after = await loadView(accountId, requestId);
  if (!after) throw new WhatsAppPayError('not_found');
  return { request: after.view, cancelled: after.status === 'cancelled' };
}
