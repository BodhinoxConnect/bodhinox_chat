/**
 * payments.payu_event (v1.5-h): applies one verified PayU webhook delivery. The webhook is only a hint:
 * the link is re-read from PayU with the workspace's own OAuth credentials (reconcilePaymentLink), and a
 * paid link is settled only after that authoritative fetch (settle.ts). Safe to run twice: the receipt is
 * marked processed and every step is idempotent. While this worker has PAYU_ENABLED off the job throws and
 * retries; the receipt is never marked processed unread. Ids and statuses only; nothing about the customer.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { BODHINOX_REFERENCE, PaymentLinkError, reconcilePaymentLink, resumeFlowForLink, selectLink, TERMINAL_STATUSES, type PaymentLinkStatus } from './links';
import { openExceptionTx } from './ledger';
import { payuEnabled } from './payu-enabled';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** What the webhook route stores (already minimised by parsePayuWebhook). */
export interface PayuEventReceipt {
  accountId: string;
  txnid: string;
  mihpayid: string;
  status: string;
  unmappedstatus: string | null;
  udf1: string | null;
  amountMinor: number | null;
}

async function markProcessed(receiptId: string): Promise<void> {
  await getWorkerPrisma().$executeRaw`UPDATE webhook_receipts SET status='processed' WHERE id=${receiptId}::uuid`;
}

export async function handlePayuEventJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const receiptId = typeof payload.receiptId === 'string' && UUID.test(payload.receiptId) ? payload.receiptId : null;
  if (!receiptId) throw new Error('Invalid PayU event job contract');
  const receipts = await getWorkerPrisma().$queryRaw<{ payload: PayuEventReceipt; status: string }[]>`
    SELECT payload,status FROM webhook_receipts WHERE id=${receiptId}::uuid AND provider='payu'`;
  const receipt = receipts[0];
  if (!receipt || receipt.status === 'processed') return;
  if (receipt.payload?.accountId !== accountId) throw new Error('PayU event tenant mismatch');
  // Switched off on this worker: nothing changes and the receipt stays unprocessed; the job retries.
  if (!payuEnabled()) throw new Error('PayU is switched off on this worker; the event will be retried');

  const event = receipt.payload;
  const row = event.udf1
    ? await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const found = await selectLink(tx, accountId, { referenceId: event.udf1! });
      return found && found.provider === 'payu' ? found : null;
    }, getWorkerPrisma())
    : null;

  if (row && event.status === 'success' && row.status !== 'paid' && TERMINAL_STATUSES.has(row.status as PaymentLinkStatus)) {
    // Paid on a link we hold as expired, cancelled or failed (paid during a cancel, a wrong expiry assumption, or a
    // create we marked failed that PayU made). reconcilePaymentLink stops at terminal rows, so the fetch and settle run
    // directly: a fetched 'paid' wins over the ended status and the captured payment is settled (as Razorpay's job does).
    // A row with no PayU link id (a create we marked failed) has nothing to fetch by: surfaced below.
    let handled = false;
    if (row.provider_link_id) {
      const { verifyAndSettle } = await import('./settle');
      const outcomes = await verifyAndSettle(accountId, row.id);
      handled = outcomes.some((o) => o.kind === 'settled' || o.kind === 'unattached' || o.kind === 'exception' || o.kind === 'duplicate'
        || (o.kind === 'skipped' && (o.reason === 'merchant_changed' || o.reason === 'reference_mismatch')));
    }
    if (!handled) {
      // PayU says success but its own read shows no captured payment (or there is no PayU link to read): surfaced for review, never cleared quietly.
      await withTenant({ accountId, role: 'owner' }, (tx) => openExceptionTx(tx, {
        accountId, kind: 'payment_unmatched', subjectKey: `link:${row.id}`, paymentLinkId: row.id,
        orderId: row.order_id, appointmentId: row.appointment_id, detail: 'late_payment_unverified',
      }), getWorkerPrisma());
    }
    const fresh = await withTenant({ accountId, role: 'owner' }, (tx) => selectLink(tx, accountId, { id: row.id }), getWorkerPrisma());
    if (fresh?.status === 'paid') await resumeFlowForLink(fresh);
  } else if (row) {
    let status: PaymentLinkStatus;
    try {
      // PayU fetch (link and transactions), then the state machine; 'busy' while the row is still 'creating' throws, so the job retries.
      status = (await reconcilePaymentLink(accountId, row.id)).link.status;
    } catch (error) {
      // Disconnected meanwhile: there is nothing to read the truth with; the receipt is done.
      if (error instanceof PaymentLinkError && error.code === 'not_connected') return markProcessed(receiptId);
      throw error;
    }
    if (status === 'paid') {
      // Settlement here, not left quiet: a provider failure throws so the job retries (settlement is idempotent).
      const { verifyAndSettle } = await import('./settle');
      await verifyAndSettle(accountId, row.id);
      await resumeFlowForLink({ ...row, status });
    }
  } else if (event.status === 'success' && event.udf1 && BODHINOX_REFERENCE.test(event.udf1)) {
    // Paid with one of our references but no PayU row in this workspace: never credited, surfaced for review.
    const { openUnmatchedLinkException } = await import('./settle');
    await openUnmatchedLinkException(accountId, `payu:${event.txnid}`);
  }
  // Anything else is not ours: a shared PayU merchant also takes payments outside Bodhinox.
  await markProcessed(receiptId);
}
