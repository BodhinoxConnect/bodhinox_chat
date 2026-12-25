/**
 * Backlog 348: payments.failed_check. A customer's payment attempt failed at the gateway: ten minutes later this job looks
 * whether the payment link is still unpaid, and only then records payment.failed, which rules and flows start on.
 * Behind PAYMENT_EVENT_TRIGGERS_ENABLED (off by default); a job that finds it off ends without doing anything.
 *
 * The webhook is only a hint. PayU names our reference itself. Razorpay's payment.failed names a payment and an order, so the
 * order is read with the workspace's own keys and its receipt is taken as our link's reference_id.
 * NOT CONFIRMED YET: that the order Razorpay makes for a payment link carries the link's reference_id as its receipt. Until a
 * test-mode payment has shown it, the switch must stay off. If it is wrong no link is found and nothing is sent.
 *
 * The link is looked up in the job's own workspace only, then read again at the provider: a paid one is settled here as in any
 * reconcile. At most one event per link, however many attempts fail: payment_links.last_failed_at is set once, in the same
 * transaction as the event. (payment_links.status='failed' is something else: the link could not be created.)
 * WhatsApp Pay requests are left out: they live in another table and their own lookup already shows a failed attempt.
 * Ids and codes only; nothing about the customer is read or logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { emitDomainEvent } from '@/lib/events/emit';
import { paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { minorFromDb } from '@/lib/commerce/money';
import { linkClosed, readLinkTx } from './link-reminders';
import { PaymentLinkError, reconcilePaymentLink, selectLink } from './links';
import { loadRazorpaySecrets, PaymentProviderError } from './providers';
import { fetchOrder, RazorpayError } from './razorpay';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

type Receipt = { accountId?: string; orderId?: string; udf1?: string | null };

/** Runs one check. Returns the code of what happened (tests). A provider failure throws, so the job is retried. */
export async function handleFailedPaymentJob(accountId: string, payload: Record<string, unknown>, now = new Date()): Promise<string> {
  const receiptId = typeof payload.receiptId === 'string' && UUID.test(payload.receiptId) ? payload.receiptId : null;
  if (!receiptId) throw new Error('Invalid failed payment job contract');
  const [receipt] = await getWorkerPrisma().$queryRaw<{ provider: string; payload: Receipt }[]>`
    SELECT provider,payload FROM webhook_receipts WHERE id=${receiptId}::uuid AND provider IN ('razorpay','payu')`;
  if (!receipt) return 'missing';
  if (receipt.payload?.accountId !== accountId) throw new Error('Failed payment tenant mismatch');
  const code = paymentEventTriggersEnabled() ? await check(accountId, receipt.provider, receipt.payload, now) : 'switched_off';
  // A PayU receipt belongs to payments.payu_event, which marks it itself.
  if (receipt.provider === 'razorpay') await getWorkerPrisma().$executeRaw`UPDATE webhook_receipts SET status='processed' WHERE id=${receiptId}::uuid`;
  return code;
}

async function check(accountId: string, provider: string, event: Receipt, now: Date): Promise<string> {
  let reference = event.udf1 ?? null;
  let keyId: string | null = null;
  if (provider === 'razorpay') {
    if (!event.orderId) return 'not_ours';
    try {
      const secrets = await loadRazorpaySecrets(accountId);
      keyId = secrets.keyId;
      reference = (await fetchOrder({ keyId: secrets.keyId, keySecret: secrets.keySecret, id: event.orderId })).receipt;
    } catch (error) {
      if (error instanceof PaymentProviderError) return 'not_connected';
      if (error instanceof RazorpayError && error.reason === 'not_found') return 'not_ours';
      throw error;
    }
  }
  // A shared gateway account also takes payments made outside Bodhinox.
  if (!reference) return 'not_ours';
  const link = await worker(accountId, (tx) => selectLink(tx, accountId, { referenceId: reference }));
  if (!link || link.provider !== provider) return 'not_ours';
  // Never judged with other keys than the ones it was made under (as settle.ts).
  if (keyId && link.provider_key_id && link.provider_key_id !== keyId) return 'merchant_changed';

  try {
    // Reads the link again at the provider and applies what it says; 'busy' and provider failures throw, so the job retries.
    const { link: fresh } = await reconcilePaymentLink(accountId, link.id);
    if (fresh.status !== 'created') return 'link_closed';
  } catch (error) {
    if (error instanceof PaymentLinkError && error.code === 'not_connected') return 'not_connected';
    throw error;
  }
  return worker(accountId, async (tx) => {
    // Also closed when it is about to expire, or its order or appointment was paid another way or cancelled.
    const closed = linkClosed(await readLinkTx(tx, accountId, link.id), now);
    if (closed) return closed;
    const [row] = await tx.$queryRaw<{ order_id: string | null; appointment_id: string | null; amount_minor: bigint; currency: string; contact_id: string | null }[]>`
      UPDATE payment_links l SET last_failed_at=${now}
      WHERE l.account_id=${accountId}::uuid AND l.id=${link.id}::uuid AND l.status='created' AND l.last_failed_at IS NULL
      RETURNING l.order_id::text AS order_id, l.appointment_id::text AS appointment_id, l.amount_minor, l.currency,
        COALESCE((SELECT o.contact_id FROM orders o WHERE o.account_id=l.account_id AND o.id=l.order_id), l.contact_id,
          (SELECT a.contact_id FROM appointments a WHERE a.account_id=l.account_id AND a.id=l.appointment_id))::text AS contact_id`;
    if (!row) return 'already_recorded';
    await emitDomainEvent(tx, {
      accountId, type: 'payment.failed', subject: { kind: 'payment_link', id: link.id }, contactId: row.contact_id,
      data: {
        payment_link_id: link.id, order_id: row.order_id, appointment_id: row.appointment_id,
        amount_minor: minorFromDb(row.amount_minor), currency: row.currency, source: provider,
      },
      dedupeKey: `payment-link:${link.id}:failed`,
    });
    return 'recorded';
  });
}
