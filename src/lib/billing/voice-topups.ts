// Top-ups of the prepaid calling balance (ca3-a): one-time payments on the platform's own Razorpay account. Server only.
//
//   1. startTopup stores the top-up and its later looks, asks Razorpay for an order and gives its id to the payment window.
//   2. The signed webhook names the order: recordTopupEvent stores the event and queues voice.topup before the 200.
//   3. creditTopup adds the money once: a paid status under a row lock, and one ledger entry per top-up. The GST invoice follows in the
//      same transaction; when it cannot be issued, the customer keeps the money and staff get an item.
// Only the webhook (2) and the staff check (checkTopupWithRazorpay) credit. The browser's word credits nothing, and neither does a look of
// ours: it finds a payment whose webhook never came and tells staff. All of this but startTopup also runs while the balance is switched
// off: money that was paid must arrive.
//
// Money is whole paise. The credit is without GST, the charge is the credit plus the buyer's GST; whole rupees make 18% exact.
// Lock order: accounts, the top-up, the wallet (by its ledger entry), the invoice counter last. A purge locks accounts first.
// Provider ids stay in the database and the staff items: never in a log, and only the order id leaves in an answer.

import { randomUUID } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { walletMinutePrice } from '@/lib/voice/wallet/price';
import { queueRentTx } from '@/lib/voice/wallet/rent';
import type { ReconciliationKind, VoiceTopupCheck } from '@/types/platform';
import { packChargeMinor } from './addons';
import { recordBillingNotice } from './billing-notify';
import { sellerStateCode } from './gst';
import { InvoiceConfigError, issueInvoice } from './invoices';
import { getBillingProfile } from './profile';
import type { OrderPayment, OrderProvider, ProviderNotes } from './provider';
import { billingConfig, getBillingProvider, ORDER_ID, PAYMENT_ID } from './razorpay-billing';
import { openReconciliationItem } from './reconciliation';
import { suspensionReason } from './suspension';

export const VOICE_TOPUP_JOB = 'voice.topup';
/** Smallest and largest top-up, in rupees without GST. */
export const TOPUP_RUPEES = { min: 100, max: 100_000 } as const;
const HOUR_MS = 3_600_000;
/** When we look at an order ourselves. Razorpay captures an authorised payment up to 3 days later, so the last look comes after that. */
const LOOKS_AFTER_MS = [HOUR_MS, 24 * HOUR_MS, 96 * HOUR_MS];
/** In the notes of the order and of the payment: a payment with an order we do not know is still seen as ours. */
const NOTE_KIND = 'bodhinox_voice_topup';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TopupErrorCode = 'not_found' | 'not_configured' | 'invalid_amount' | 'workspace_suspended' | 'workspace_closing' | 'demo_workspace' | 'profile_required' | 'outside_india'
  | 'unknown_topup' | 'provider_rejected' | 'provider_unavailable';

export class TopupError extends Error {
  constructor(readonly code: TopupErrorCode, readonly status: number) {
    super(code);
    this.name = 'TopupError';
  }
}

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>, userId?: string) =>
  withTenant({ accountId, userId, role: 'owner' }, fn, getWorkerPrisma());

// ---------------------------------------------------------------------------
// The order.

/** What the payment window needs; it passes `notes` on to Razorpay. */
export interface TopupOrder {
  topupId: string;
  orderId: string;
  keyId: string;
  /** What is paid, GST included, in paise. */
  amountMinor: number;
  prefill: { name: string; email: string };
  notes: ProviderNotes;
}

/** Whole rupees within the limits, as paise. */
export function topupCredit(rupees: unknown): number {
  if (typeof rupees !== 'number' || !Number.isInteger(rupees) || rupees < TOPUP_RUPEES.min || rupees > TOPUP_RUPEES.max)
    throw new TopupError('invalid_amount', 400);
  return rupees * 100;
}

/** Stores a top-up and gets its order. The caller has checked the member. */
export async function startTopup(member: { accountId: string; userId: string }, rupees: unknown, provider: OrderProvider | null = getBillingProvider()): Promise<TopupOrder> {
  const { accountId, userId } = member;
  const credit = topupCredit(rupees);
  const keyId = billingConfig()?.keyId, seller = sellerStateCode();
  // Every payment needs a GST invoice, and that needs the seller's state.
  if (!provider || !keyId || !seller) throw new TopupError('not_configured', 503);
  const topupId = randomUUID();
  const { profile, charge } = await worker(accountId, async (tx) => {
    // Switched off, or no price yet: nothing would ever use the money.
    if ((await walletMinutePrice(tx)) === null) throw new TopupError('not_found', 404);
    const stopped = await suspensionReason(tx, accountId);
    if (stopped) throw new TopupError(stopped === 'closing' ? 'workspace_closing' : stopped === 'demo' ? 'demo_workspace' : 'workspace_suspended', 409);
    const profile = await getBillingProfile(tx, accountId);
    if (!profile) throw new TopupError('profile_required', 409);
    if (profile.country !== 'IN') throw new TopupError('outside_india', 409);
    const charge = await packChargeMinor(tx, accountId, credit, seller);
    await tx.$executeRaw`INSERT INTO voice_topups(id,account_id,credit_paise,charge_paise,created_by)
      VALUES(${topupId}::uuid,${accountId}::uuid,${credit},${charge},${userId}::uuid)`;
    for (const [i, after] of LOOKS_AFTER_MS.entries())
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
        VALUES(${VOICE_TOPUP_JOB},${accountId}::uuid,${JSON.stringify({ topupId, last: i === LOOKS_AFTER_MS.length - 1 })}::jsonb,
          ${`voice-topup-look:${topupId}:${i + 1}`},${new Date(Date.now() + after)},${defaultMaxAttempts(VOICE_TOPUP_JOB)}) ON CONFLICT(dedupe_key) DO NOTHING`;
    return { profile, charge };
  }, userId);

  const notes = { kind: NOTE_KIND, topup_id: topupId, account_id: accountId };
  const order = await provider.createOrder({ amountMinor: charge, reference: topupId, notes });
  // An unclear answer fails too: nobody can pay an order whose id never reached the browser, and the member starts a new one.
  const orderId = order.outcome === 'ok' ? order.value.id : null;
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE voice_topups SET provider_order_id=${orderId}, status=${orderId ? 'created' : 'failed'}
    WHERE account_id=${accountId}::uuid AND id=${topupId}::uuid AND status='created' AND provider_order_id IS NULL`);
  if (!orderId) throw new TopupError(order.outcome === 'rejected' ? 'provider_rejected' : 'provider_unavailable', 502);
  return { topupId, orderId, keyId, amountMinor: charge, prefill: { name: profile.legalName, email: profile.email }, notes };
}

// ---------------------------------------------------------------------------
// The webhook.

const TOPUP_EVENTS: ReadonlySet<string> = new Set(['payment.captured', 'refund.processed', 'payment.dispute.created']);

/** What is kept of an event (billing_events.payload): ids and amounts only. */
export interface TopupEvent {
  type: string;
  paymentId: string;
  orderId: string | null;
  amountMinor: number | null;
  /** All refunds of the payment so far. */
  refundedMinor: number | null;
  currency: string | null;
  refundId: string | null;
  disputeId: string | null;
  disputedMinor: number | null;
  /** From the payment's notes, which passed through a browser: a hint for staff, never a reason to credit. */
  hint: { topupId: string | null; accountId: string | null } | null;
}

/** The top-up side of a verified webhook body, or null for every event that is not about a one-time payment. */
export function parseTopupEvent(body: unknown): TopupEvent | null {
  const root = body as { event?: unknown; payload?: Record<string, { entity?: Record<string, unknown> } | undefined> } | null;
  if (typeof root?.event !== 'string' || !TOPUP_EVENTS.has(root.event)) return null;
  const payment = root.payload?.payment?.entity, refund = root.payload?.refund?.entity, dispute = root.payload?.dispute?.entity;
  const id = (v: unknown, pattern: RegExp) => (typeof v === 'string' && pattern.test(v) ? v : null);
  const amount = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const paymentId = id(payment?.id, PAYMENT_ID);
  if (!payment || !paymentId) return null;
  const notes = (payment.notes ?? {}) as Record<string, unknown>;
  return {
    type: root.event, paymentId, orderId: id(payment.order_id, ORDER_ID), amountMinor: amount(payment.amount),
    refundedMinor: amount(payment.amount_refunded), currency: id(payment.currency, /^[A-Z]{3}$/),
    refundId: id(refund?.id, /^rfnd_[A-Za-z0-9]{1,40}$/), disputeId: id(dispute?.id, /^disp_[A-Za-z0-9]{1,40}$/), disputedMinor: amount(dispute?.amount),
    hint: notes.kind === NOTE_KIND ? { topupId: id(notes.topup_id, UUID), accountId: id(notes.account_id, UUID) } : null,
  };
}

const eventDetail = (event: TopupEvent) => ({ payment_id: event.paymentId, amount_minor: event.amountMinor, currency: event.currency,
  ...(event.type === 'payment.dispute.created' ? { dispute_id: event.disputeId, disputed_minor: event.disputedMinor } : {}) });

/**
 * Stores a verified event of a top-up once and queues its job in the same transaction. Call before the 200; it throws when nothing was
 * stored, so that Razorpay sends the event again. False: a repeat, or not a top-up (every subscription payment comes here too).
 */
export async function recordTopupEvent(eventId: string, body: unknown): Promise<boolean> {
  const event = parseTopupEvent(body);
  if (!event) return false;
  return getWorkerPrisma().$transaction(async (tx) => {
    const [topup] = event.orderId ? await tx.$queryRaw<{ account_id: string; topup_id: string }[]>`
      SELECT account_id::text, topup_id::text FROM crm_voice_topup_for_order(${event.orderId})` : [];
    // An order we do not know. With our mark its workspace was purged: money or a dispute then needs a person. A refund is staff's own work.
    if (!topup && (!event.hint || event.type === 'refund.processed')) return false;
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO billing_events(account_id,provider,event_id,type,payload,processed_at) VALUES(${topup?.account_id ?? null}::uuid,'razorpay',${eventId},
        ${event.type},${JSON.stringify({ ...event, topupId: topup?.topup_id ?? null })}::jsonb,${topup ? null : new Date()})
      ON CONFLICT (event_id) DO NOTHING RETURNING id::text`;
    if (!row) return false;
    if (topup)
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        VALUES(${VOICE_TOPUP_JOB},${topup.account_id}::uuid,${JSON.stringify({ eventId: row.id })}::jsonb,${`voice-topup-event:${row.id}`},${defaultMaxAttempts(VOICE_TOPUP_JOB)})
        ON CONFLICT(dedupe_key) DO NOTHING`;
    else await openForGoneWorkspace(tx, event);
    return true;
  });
}

const openForGoneWorkspace = (tx: TenantTransaction, event: TopupEvent) => openReconciliationItem(tx, event.type === 'payment.dispute.created'
  ? { accountId: null, kind: 'topup_dispute', sourceRef: event.disputeId ?? event.paymentId, detail: { ...eventDetail(event), hint: event.hint } }
  : { accountId: null, kind: 'topup_unknown', sourceRef: event.paymentId, detail: { ...eventDetail(event), hint: event.hint } });

// ---------------------------------------------------------------------------
// The credit.

interface TopupRow { status: string; credit: number; charge: number; orderId: string | null; paymentId: string | null }

/** The top-up under its lock, after its workspace; undefined when the workspace was purged. */
async function lockTopup(tx: TenantTransaction, accountId: string, topupId: string): Promise<TopupRow | undefined> {
  const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 AS one FROM accounts WHERE id=${accountId}::uuid FOR KEY SHARE`;
  if (!account) return undefined;
  const [row] = await tx.$queryRaw<{ status: string; credit_paise: bigint; charge_paise: bigint; provider_order_id: string | null; provider_payment_id: string | null }[]>`
    SELECT status, credit_paise, charge_paise, provider_order_id, provider_payment_id FROM voice_topups
    WHERE account_id=${accountId}::uuid AND id=${topupId}::uuid FOR UPDATE`;
  return row && { status: row.status, credit: Number(row.credit_paise), charge: Number(row.charge_paise), orderId: row.provider_order_id, paymentId: row.provider_payment_id };
}

export type CapturedPayment = Pick<OrderPayment, 'id' | 'amountMinor' | 'refundedMinor' | 'currency'>;

/** What a captured payment means for its top-up. Money that Razorpay already gave back is not there to credit. */
function judge(topup: TopupRow, payment: CapturedPayment): 'credit' | 'already_credited' | 'topup_second_payment' | 'topup_amount' {
  if (topup.status === 'paid') return topup.paymentId === payment.id ? 'already_credited' : 'topup_second_payment';
  return payment.currency === 'INR' && (payment.amountMinor ?? 0) - (payment.refundedMinor ?? 0) === topup.charge ? 'credit' : 'topup_amount';
}

const openItem = (tx: TenantTransaction, accountId: string, kind: ReconciliationKind, topupId: string, topup: TopupRow, payment: CapturedPayment) =>
  openReconciliationItem(tx, { accountId, kind, sourceRef: payment.id, detail: { topup_id: topupId, payment_id: payment.id, amount_minor: payment.amountMinor,
    refunded_minor: payment.refundedMinor, currency: payment.currency,
    // In paise whatever the payment's currency is: a top-up is always in rupees.
    expected_paise: topup.charge } });

/** 'unknown_topup': the workspace is gone. The two topup_ results credited nothing and opened a staff item of that kind. */
export type TopupResult = 'credited' | 'already_credited' | 'topup_amount' | 'topup_second_payment' | 'unknown_topup';

/** Adds a captured payment to the calling balance, once. `payment` comes from the signed webhook or from Razorpay itself, never from a browser. */
export async function creditTopup(accountId: string, topupId: string, captured: CapturedPayment): Promise<TopupResult> {
  return worker(accountId, async (tx) => {
    const topup = await lockTopup(tx, accountId, topupId);
    if (!topup) return 'unknown_topup';
    // Razorpay sends a missed event again as it first was, without a refund made since. The refund has an event of its own, stored before
    // its job: read after the lock, either it is seen here, or its job waits for the lock and finds the credit (checkRefund). One without a
    // total counts as a full refund.
    const [known] = await tx.$queryRaw<{ paise: bigint | null }[]>`SELECT max(COALESCE((payload->>'refundedMinor')::bigint, ${topup.charge}::bigint)) AS paise
      FROM billing_events WHERE account_id=${accountId}::uuid AND type='refund.processed' AND payload->>'paymentId'=${captured.id}`;
    const payment = { ...captured, refundedMinor: Math.max(captured.refundedMinor ?? 0, Number(known.paise ?? 0)) };
    const verdict = judge(topup, payment);
    if (verdict === 'already_credited') return verdict;
    if (verdict !== 'credit') {
      await openItem(tx, accountId, verdict, topupId, topup, payment);
      return verdict;
    }
    await tx.$executeRaw`INSERT INTO voice_wallets(account_id) VALUES(${accountId}::uuid) ON CONFLICT DO NOTHING`;
    // The entry moves the balance (a trigger). A second one for this top-up is refused by its key, and everything here with it.
    await tx.$executeRaw`INSERT INTO voice_wallet_ledger(account_id,kind,amount_paise,entry_key,topup_id)
      VALUES(${accountId}::uuid,'topup',${topup.credit},${`topup:${topupId.toLowerCase()}`},${topupId}::uuid)`;
    await tx.$executeRaw`UPDATE voice_topups SET status='paid', provider_payment_id=${payment.id}, paid_at=now()
      WHERE account_id=${accountId}::uuid AND id=${topupId}::uuid`;
    await invoiceTopup(tx, accountId, topupId, topup, payment);
    // ca3-b: a phone number that waits for its rent.
    await queueRentTx(tx, accountId, `topup:${topupId}`);
    return 'credited';
  });
}

/** The invoice of a credited top-up, in a savepoint: whatever goes wrong here, the customer keeps the money and staff get an item. */
async function invoiceTopup(tx: TenantTransaction, accountId: string, topupId: string, topup: TopupRow, payment: CapturedPayment): Promise<void> {
  await tx.$executeRaw`SAVEPOINT topup_invoice`;
  try {
    const seller = sellerStateCode();
    if (seller && (await packChargeMinor(tx, accountId, topup.credit, seller)) !== topup.charge)
      throw new InvoiceConfigError('The GST of the buyer changed after the payment began');
    const invoice = await issueInvoice(tx, { accountId, provider: 'razorpay', providerInvoiceId: null, providerPaymentId: payment.id, amountMinor: topup.charge,
      currency: 'INR', periodStart: null, periodEnd: null, planName: '', interval: null, description: 'AI calling balance' });
    if (invoice.created) await recordBillingNotice(tx, accountId, 'invoice_issued', `invoice_issued:${invoice.id}`, { number: invoice.number });
    await tx.$executeRaw`RELEASE SAVEPOINT topup_invoice`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT topup_invoice`;
    await openReconciliationItem(tx, { accountId, kind: 'invoice_unissued', sourceRef: payment.id, detail: { reason: error instanceof Error ? error.name : 'Error',
      topup_id: topupId, payment_id: payment.id, amount_minor: topup.charge, currency: 'INR' } });
  }
}

// ---------------------------------------------------------------------------
// The job, and the staff check.

/** The voice.topup job: { eventId }, a stored webhook event, or { topupId, last }, our own look at an order. */
export async function runVoiceTopupJob(accountId: string, payload: Record<string, unknown>, assertLease: () => void = () => {},
  provider: OrderProvider | null = getBillingProvider()): Promise<void> {
  const id = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);
  const eventId = id(payload.eventId), topupId = id(payload.topupId);
  if (eventId) return applyEvent(accountId, eventId, assertLease);
  if (topupId) return lookAtOrder(accountId, topupId, payload.last === true, assertLease, provider);
  throw new Error('Invalid top-up job');
}

async function applyEvent(accountId: string, eventId: string, assertLease: () => void): Promise<void> {
  const db = getWorkerPrisma();
  const [row] = await db.$queryRaw<{ payload: TopupEvent & { topupId: string } }[]>`
    SELECT payload FROM billing_events WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND processed_at IS NULL`;
  if (!row) return;
  const event = row.payload;
  assertLease();
  if (event.type === 'payment.captured') {
    const result = await creditTopup(accountId, event.topupId, { ...event, id: event.paymentId });
    // Purged a moment ago: the money has no balance to go to any more.
    if (result === 'unknown_topup') await db.$transaction((tx) => openForGoneWorkspace(tx, event));
  } else if (event.type === 'refund.processed') await checkRefund(accountId, event);
  else
    await worker(accountId, async (tx) => {
      if (await lockTopup(tx, accountId, event.topupId))
        await openReconciliationItem(tx, { accountId, kind: 'topup_dispute', sourceRef: event.disputeId ?? event.paymentId, detail: { topup_id: event.topupId, ...eventDetail(event) } });
    });
  // Last: a run that stops before this does the same again, and every step above is safe to repeat.
  await db.$executeRaw`UPDATE billing_events SET processed_at=now() WHERE id=${eventId}::uuid`;
}

/** Staff take a refund from the balance first and then pay it back in Razorpay. More paid back there than taken here needs a person. */
async function checkRefund(accountId: string, event: TopupEvent & { topupId: string }): Promise<void> {
  await worker(accountId, async (tx) => {
    const topup = await lockTopup(tx, accountId, event.topupId);
    // A second payment of a paid order was never credited, so giving it back takes nothing from the balance.
    if (!topup || (topup.paymentId && topup.paymentId !== event.paymentId)) return;
    const [taken] = await tx.$queryRaw<{ paise: bigint }[]>`SELECT COALESCE(-sum(amount_paise),0)::bigint AS paise FROM voice_wallet_ledger
      WHERE account_id=${accountId}::uuid AND topup_id=${event.topupId}::uuid AND kind='refund'`;
    // The same refund with its GST. Refunds are whole rupees, so this is exact.
    const recorded = Number((taken.paise * BigInt(topup.charge)) / BigInt(topup.credit));
    if (event.refundedMinor !== null && event.refundedMinor <= recorded) return;
    await openReconciliationItem(tx, { accountId, kind: 'topup_refund_unrecorded', sourceRef: event.refundId ?? event.paymentId, detail: { topup_id: event.topupId,
      payment_id: event.paymentId, refund_id: event.refundId, refunded_minor: event.refundedMinor, recorded_minor: recorded, currency: event.currency } });
  });
}

/** The order's captured payments, asked from Razorpay. No order: nothing was ever payable. */
async function capturedPayments(provider: OrderProvider | null, orderId: string | null): Promise<OrderPayment[]> {
  if (!orderId) return [];
  if (!provider) throw new TopupError('not_configured', 503);
  const answer = await provider.orderPayments(orderId);
  if (answer.outcome !== 'ok') throw new TopupError(answer.outcome === 'rejected' ? 'provider_rejected' : 'provider_unavailable', 502);
  return answer.value.filter((p) => p.captured);
}

async function orderOf(accountId: string, topupId: string): Promise<{ orderId: string | null } | undefined> {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<{ orderId: string | null }[]>`
    SELECT provider_order_id AS "orderId" FROM voice_topups WHERE account_id=${accountId}::uuid AND id=${topupId}::uuid`);
  return row;
}

/** Our own look: a payment that was never credited goes to staff. A paid top-up is looked at too, for a second payment. */
async function lookAtOrder(accountId: string, topupId: string, last: boolean, assertLease: () => void, provider: OrderProvider | null): Promise<void> {
  const order = await orderOf(accountId, topupId);
  if (!order) return;
  // A read: an error retries the job.
  const payments = await capturedPayments(provider, order.orderId);
  assertLease();
  await worker(accountId, async (tx) => {
    const topup = await lockTopup(tx, accountId, topupId);
    if (!topup) return;
    for (const payment of payments) {
      const verdict = judge(topup, payment);
      if (verdict !== 'already_credited') await openItem(tx, accountId, verdict === 'credit' ? 'topup_not_credited' : verdict, topupId, topup, payment);
    }
    // Stopped before the order was stored, or never paid. A payment that still comes is credited all the same.
    const end = !topup.orderId ? 'failed' : last && !payments.length ? 'expired' : null;
    if (end) await tx.$executeRaw`UPDATE voice_topups SET status=${end} WHERE account_id=${accountId}::uuid AND id=${topupId}::uuid AND status='created'`;
  });
}

/**
 * Staff's "Check with Razorpay": asks Razorpay again and credits what was really paid, by the same rules as the webhook. 'not_paid': no
 * captured payment now; one may be authorised only, or refunded in full. Once the top-up is paid, every other captured payment of the order
 * is a second one, whatever its amount. The caller checks the staff member and writes the platform audit row. Throws TopupError.
 */
export async function checkTopupWithRazorpay(accountId: string, topupId: string, provider: OrderProvider | null = getBillingProvider()):
  Promise<VoiceTopupCheck> {
  if (!UUID.test(accountId) || !UUID.test(topupId)) throw new TopupError('unknown_topup', 404);
  const order = await orderOf(accountId, topupId);
  if (!order) throw new TopupError('unknown_topup', 404);
  const checked: { id: string; result: TopupResult }[] = [];
  for (const payment of await capturedPayments(provider, order.orderId))
    checked.push({ id: payment.id, result: await creditTopup(accountId, topupId, payment) });
  const main = checked.find((c) => c.result === 'credited' || c.result === 'already_credited');
  return { result: main?.result ?? checked[0]?.result ?? 'not_paid',
    secondPayments: checked.filter((c) => c !== main && (main || c.result === 'topup_second_payment')).map((c) => c.id) };
}
