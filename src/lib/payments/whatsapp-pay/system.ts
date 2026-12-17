/**
 * WhatsApp Pay asked for by the system (v2.1-c): a flow's payment step, a paid
 * booking or a shop order placed from a WhatsApp cart. requestPayInChat is the
 * one entry point; it says what the caller does next:
 *  - use_link: nothing was sent and nothing can be paid in the chat: create
 *    and send the payment link exactly as before.
 *  - sent: the bubble is in the chat; wait for the payment.
 *  - uncertain: the bubble may be in the chat. Never send a link as well (the
 *    customer could pay twice) and never send the bubble again.
 *  - settled: a replay found the request already paid, expired or failed.
 *
 * With WHATSAPP_PAY_ENABLED off the answer is use_link after one read (the
 * step's own earlier request, if any). What was already sent keeps working:
 * resuming flows and the cancel job are not gated. Logs: ids and codes only.
 */
import { createHash } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { enqueueJobTx, UUID } from '../ledger';
import { whatsappPayEnabled } from './enabled';
import { WhatsAppPayError } from './errors';
import type { OrderBill } from './order-bill';
import type { WaPayBeneficiary } from './payload';
import {
  createWhatsAppPayRequest, LIVE_PAY_REQUEST_STATUSES, PAY_CANCEL_JOB, selectPayRequestById, selectPayRequestByReference, toView,
  type WaPayRequestRow, type WaPayRequestView,
} from './requests';

export { PAY_CANCEL_JOB };

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

const reference = (input: string) => `wp_${createHash('sha256').update(`wapay:${input}`).digest('base64url').slice(0, 32)}`;

/** One per run, node and transition, like flowPaymentReference: a replay finds the same request. */
export const flowPayInChatReference = (runId: string, nodeKey: string, seq: number): string => reference(`flow:${runId}:${nodeKey}:${seq}`);
/** One per hold version. */
export const appointmentPayInChatReference = (appointmentId: string, version: number): string => reference(`appointment:${appointmentId}:${version}`);
/** One per checkout attempt. */
export const checkoutPayInChatReference = (orderId: string, attempt: number): string => reference(`checkout:${orderId}:${attempt}`);

export type PayOutcome = 'paid' | 'expired' | 'failed';

export type PayInChatResult =
  | { kind: 'use_link'; reason: string }
  | { kind: 'sent'; request: WaPayRequestView }
  | { kind: 'uncertain'; request: WaPayRequestView | null }
  | { kind: 'settled'; request: WaPayRequestView; outcome: PayOutcome; status: string };

export interface PayInChatInput {
  accountId: string;
  conversationId: string;
  referenceId: string;
  orderId?: string | null;
  appointmentId?: string | null;
  flowRunId?: string | null;
  nodeKey?: string | null;
  currency: string;
  /** The amount and, for an order, its lines (orderBill). */
  bill: OrderBill | { amountMinor: number; description: string | null };
  message: string;
  expireBy: Date;
  beneficiary?: WaPayBeneficiary | null;
}

/**
 * What a waiting flow step should make of a request now, or null to keep
 * waiting. An order's or booking's payment counts as paid only once it is
 * credited; one that opened an exception goes to the failed port for a person
 * to look at (as resumeFlowForLink does for links).
 */
export async function payRequestOutcome(row: WaPayRequestRow): Promise<{ outcome: PayOutcome; status: string } | null> {
  if (row.status === 'paid') {
    if (!row.order_id && !row.appointment_id) return { outcome: 'paid', status: 'paid' };
    const states = await worker(row.account_id, (tx) => tx.$queryRaw<{ settlement: string }[]>`
      SELECT settlement FROM customer_payments WHERE account_id=${row.account_id}::uuid AND whatsapp_pay_request_id=${row.id}::uuid AND status='captured'`);
    if (states.some((s) => s.settlement === 'settled')) return { outcome: 'paid', status: 'paid' };
    if (states.some((s) => s.settlement === 'exception')) return { outcome: 'failed', status: 'payment_review' };
    return null;
  }
  if (row.status === 'expired' || row.status === 'cancelled') return { outcome: 'expired', status: row.status };
  if (row.status === 'failed') return { outcome: 'failed', status: 'failed' };
  if (row.status === 'sent' && row.failure_code === 'payment_review') return { outcome: 'failed', status: 'payment_review' };
  return null;
}

/** Asks for a payment inside the chat, once per reference. See the file header for what each answer means. */
export async function requestPayInChat(input: PayInChatInput): Promise<PayInChatResult> {
  const existing = await worker(input.accountId, (tx) => selectPayRequestByReference(tx, input.accountId, input.referenceId));
  if (existing) {
    if (existing.status === 'rejected') return { kind: 'use_link', reason: 'meta_rejected' };
    if (existing.status !== 'claimed' && existing.status !== 'unknown') {
      const settled = await payRequestOutcome(existing);
      return settled ? { kind: 'settled', request: toView(existing), ...settled } : { kind: 'sent', request: toView(existing) };
    }
  }
  if (!whatsappPayEnabled()) return existing ? { kind: 'uncertain', request: toView(existing) } : { kind: 'use_link', reason: 'disabled' };
  if (!existing && input.currency !== 'INR') return { kind: 'use_link', reason: 'currency_not_supported' };
  // The same stops as any automated send: a suspended workspace, or (for a flow) an agent who took over.
  const stop = await automatedSendStopReason(input.accountId, input.conversationId, !input.flowRunId);
  if (stop) return existing ? { kind: 'uncertain', request: toView(existing) } : { kind: 'use_link', reason: stop };

  try {
    const { request, send } = await createWhatsAppPayRequest({
      ...input.bill, accountId: input.accountId, conversationId: input.conversationId, message: input.message, expireBy: input.expireBy,
      beneficiary: input.beneficiary ?? null, manual: false,
      system: {
        referenceId: input.referenceId, orderId: input.orderId, appointmentId: input.appointmentId, flowRunId: input.flowRunId, nodeKey: input.nodeKey,
      },
    });
    if (send.status === 'sent') return { kind: 'sent', request };
    if (send.status === 'rejected') return { kind: 'use_link', reason: 'meta_rejected' };
    return { kind: 'uncertain', request };
  } catch (error) {
    if (!(error instanceof WhatsAppPayError)) throw error;
    // Refused before anything was written, so a link is safe, unless an earlier attempt's bubble may be out
    // (reference_conflict: another attempt stored this reference while we were asking).
    if (existing || error.code === 'reference_conflict') return { kind: 'uncertain', request: existing ? toView(existing) : null };
    return { kind: 'use_link', reason: error.code };
  }
}

/** Resumes the flow run waiting on this request, if any. Idempotent: the engine checks the run still waits on it. */
export async function resumeFlowForPayRequest(row: WaPayRequestRow): Promise<void> {
  if (!row.flow_run_id || !row.node_key) return;
  const settled = await payRequestOutcome(row);
  if (!settled) return;
  // Loaded on demand: the engine imports this module for the step itself.
  const { resumePaymentLinkRun } = await import('@/lib/flows/engine');
  const args = { accountId: row.account_id, runId: row.flow_run_id, nodeKey: row.node_key, referenceId: row.reference_id, ...settled };
  // Re-check and cancel come from an API route, which has no job scope; the engine's steps need one.
  await withJobScope({ accountId: row.account_id, role: 'owner' }, () => resumePaymentLinkRun(args));
}

/**
 * The same by id, after the money outcome is stored: a failure never hides
 * that outcome from the caller. It queues one more pass of the payment event
 * job, which is idempotent and throws (throwOnFailure) until the run moves on.
 */
export async function resumePayRequestFlow(accountId: string, requestId: string, opts: { throwOnFailure?: boolean } = {}): Promise<void> {
  const row = await worker(accountId, (tx) => selectPayRequestById(tx, accountId, requestId));
  if (!row?.flow_run_id) return;
  try {
    await resumeFlowForPayRequest(row);
  } catch (error) {
    if (opts.throwOnFailure) throw error;
    console.error('[whatsapp-pay] flow resume failed', { request: requestId, code: 'resume_failed' });
    await worker(accountId, (tx) => enqueueJobTx(tx, accountId, 'payments.whatsapp_pay_event',
      { referenceId: row.reference_id, hint: 'other' }, `wapay-resume:${row.id}:${row.status}`));
  }
}

/** A request by reference (worker role), for the flow engine's catch-up. */
export function findPayRequestByReference(accountId: string, referenceId: string): Promise<WaPayRequestRow | null> {
  return worker(accountId, (tx) => selectPayRequestByReference(tx, accountId, referenceId));
}

/**
 * Makes sure the request under this reference can no longer be paid, so a
 * payment link may take its place: 'closed' when it is cancelled, expired or
 * refused (or was never made); 'open' when it is paid, under review, or its
 * cancel was refused or unclear, and then no link may be made. Throws while a
 * payment is in progress or a provider cannot be reached, so the job retries.
 */
export async function closePayInChat(accountId: string, referenceId: string): Promise<'closed' | 'open'> {
  let row = await findPayRequestByReference(accountId, referenceId);
  if (row && (LIVE_PAY_REQUEST_STATUSES as readonly string[]).includes(row.status)) {
    const { cancelPayRequest } = await import('./order-status');
    try {
      await cancelPayRequest(accountId, null, row.id, { unclear: true });
    } catch (error) {
      if (!(error instanceof WhatsAppPayError) || error.code === 'payment_in_progress' || error.code === 'provider_unavailable') throw error;
      console.warn('[whatsapp-pay] request not closed', { request: row.id, code: error.code });
    }
    row = await findPayRequestByReference(accountId, referenceId);
  }
  return !row || ['cancelled', 'expired', 'rejected', 'failed'].includes(row.status) ? 'closed' : 'open';
}

/**
 * Job payments.whatsapp_pay_cancel: its order or booking closed, so the
 * request still waiting for payment is cancelled (verified first: a paid one
 * settles instead). Retried only while a payment is in progress or a provider
 * cannot be reached; a refused or unclear cancel is recorded and never re-sent.
 */
export async function handlePayCancelJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const requestId = typeof payload.requestId === 'string' && UUID.test(payload.requestId) ? payload.requestId : null;
  if (!requestId) throw new Error('Invalid WhatsApp Pay cancel job contract');
  const { cancelPayRequest } = await import('./order-status');
  try {
    await cancelPayRequest(accountId, null, requestId);
  } catch (error) {
    if (error instanceof WhatsAppPayError && error.code !== 'payment_in_progress' && error.code !== 'provider_unavailable') return;
    throw error;
  }
}
