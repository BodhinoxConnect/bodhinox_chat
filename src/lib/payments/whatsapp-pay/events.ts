/**
 * WhatsApp Pay payment status webhooks (v2.1-b). A `statuses[]` entry with
 * type 'payment' and one of our references (wp_...) only queues one job: the
 * webhook never looks anything up, changes no state and never settles money.
 * The job proves the payment with Meta's lookup and the tenant's own Razorpay
 * keys (verify.ts) before anything is credited.
 *
 * Not gated by WHATSAPP_PAY_ENABLED: a request sent while the switch was on
 * still settles after it is turned off. A reference that is not ours never
 * reaches this file (the webhook keeps its old path for it).
 *
 * Job payloads hold the reference and an enum only: no amount, phone, name or
 * Meta error text is stored or logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueJobTx, openExceptionTx } from '../ledger';
import { WA_PAY_REFERENCE } from './payload';

export const WA_PAY_EVENT_JOB = 'payments.whatsapp_pay_event';

export type WaPayEventHint = 'captured' | 'pending' | 'failed' | 'other';
const HINTS: readonly WaPayEventHint[] = ['captured', 'pending', 'failed', 'other'];

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const safeId = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.replace(/[^A-Za-z0-9_]/g, '').slice(0, 64);
};

/** Our reference on a payment status entry, or null. */
function referenceOf(status: unknown): string | null {
  const s = record(status);
  const payment = record(s?.payment);
  const reference = payment?.reference_id;
  return typeof reference === 'string' && WA_PAY_REFERENCE.test(reference) ? reference : null;
}

/** A WhatsApp Pay payment status for one of our requests (type 'payment' and a wp_ reference). */
export function isWaPayStatus(status: unknown): boolean {
  const s = record(status);
  return s?.type === 'payment' && referenceOf(s) !== null;
}

/** The job's hint and dedupe key for one status entry, or null when it is not ours. */
export function waPayEventOf(accountId: string, status: unknown): { referenceId: string; hint: WaPayEventHint; dedupeKey: string } | null {
  const s = record(status);
  const referenceId = referenceOf(s);
  if (!s || !referenceId) return null;
  const transaction = record(record(s.payment)?.transaction);
  const hint: WaPayEventHint = s.status === 'captured' ? 'captured'
    : s.status === 'failed' || transaction?.status === 'failed' ? 'failed'
      : s.status === 'pending' ? 'pending' : 'other';
  const txId = safeId(transaction?.pg_transaction_id) || safeId(transaction?.id);
  return { referenceId, hint, dedupeKey: `wapay-event:${accountId}:${referenceId}:${hint}:${txId}` };
}

/**
 * Queues `payments.whatsapp_pay_event` for one of our payment statuses (worker
 * role, deduplicated per reference, hint and transaction). Returns false and
 * writes nothing for a foreign reference or a malformed entry.
 */
export async function queueWaPayEvent(accountId: string, status: { status?: unknown; payment?: unknown }): Promise<boolean> {
  const event = waPayEventOf(accountId, status);
  if (!event) return false;
  await withTenant({ accountId, role: 'owner' }, (tx) =>
    enqueueJobTx(tx, accountId, WA_PAY_EVENT_JOB, { referenceId: event.referenceId, hint: event.hint }, event.dedupeKey), getWorkerPrisma());
  return true;
}

/**
 * The job: finds the request by reference in this workspace and verifies it.
 * A captured status for one of our references with no row here is surfaced
 * as payment_unmatched and never credited. Throws on a provider or
 * connection failure so the queue retries.
 */
export async function handleWaPayEventJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const referenceId = typeof payload.referenceId === 'string' && WA_PAY_REFERENCE.test(payload.referenceId) ? payload.referenceId : null;
  if (!referenceId) throw new Error('Invalid WhatsApp Pay event job contract');
  const hint: WaPayEventHint = HINTS.includes(payload.hint as WaPayEventHint) ? (payload.hint as WaPayEventHint) : 'other';
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM whatsapp_pay_requests WHERE account_id=${accountId}::uuid AND reference_id=${referenceId}`, getWorkerPrisma());
  if (!rows[0]) {
    if (hint === 'captured') {
      await withTenant({ accountId, role: 'owner' }, (tx) => openExceptionTx(tx, {
        accountId, kind: 'payment_unmatched', subjectKey: `wapay:${referenceId}`, detail: 'no_request_row',
      }), getWorkerPrisma());
    }
    return;
  }
  const { verifyAndSettleWaPay } = await import('./verify');
  // Every step is idempotent, so a flow that could not be resumed is tried again by the queue.
  await verifyAndSettleWaPay(accountId, rows[0].id, { hint, throwOnResumeFailure: true });
}
