/**
 * ie-f: commerce.cod_prepaid_offer. A buyer who chose cash on delivery is offered a small discount to pay online now, in their
 * WhatsApp chat. Behind COD_TO_PREPAID_ENABLED and the workspace's own setting (payment_nudge_settings), both off by default.
 *
 * One offer per order, ever: the cod_prepaid_offers row is written before the link is made, and it fixes the discount. Then one
 * payment link under the reference derived from the order, then one message through dispatchOnce. A retry finds the row, the link and
 * the intent, so nothing is made or sent twice; an unclear send is recorded for staff (Settings > Needs review) and not repeated.
 *
 * It is marketing: any opt-out, a block, an agent's takeover or Spam stops it, it waits for quiet hours (ie-a) and its template needs
 * the MARKETING category. Free text only inside the customer window. An offer that is not sent has its link cancelled, because an
 * open one blocks the courier (fulfilment/shipments.ts). Paying it is settled in payments/settle.ts (creditCodPrepaidTx).
 * Logs carry ids and codes only.
 */
import { randomUUID } from 'node:crypto';
import type { TenantTransaction } from '@/lib/db/tenant';
import { formatMoney } from '@/lib/format/money';
import { getT } from '@/lib/i18n/translate';
import { NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import {
  codPrepaidReference, codShipmentExistsTx, COD_PREPAID_OFFER_JOB, computeCodPrepaidOffer,
} from '@/lib/payments/cod-prepaid-rules';
import { CANCEL_LINK_JOB, createPaymentLinkRecord, PaymentLinkError } from '@/lib/payments/links';
import { codToPrepaidEnabled } from '@/lib/payments/nudge-flags';
import { workerPaymentNudgesTx } from '@/lib/payments/nudge-settings';
import { orderDue } from '@/lib/payments/settle';
import { checkSendGuard, guardWakeAt, loadActiveSendGuard, quietHoldUntil, releaseUnsent, releaseUntried, watchSend, type ActiveSendGuard } from '@/lib/send-guard/guard';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { cartSendContext, dispatchCartMessage, rejectedByProvider, windowOpen, type CartSend } from './cart-followup-jobs';
import { minorFromDb } from './money';
import { loadTemplate, orderReference, orderTemplateOutcome, worker } from './order-followup';
import { isStoreOrderSource } from './store-order';

/** An "order:" key, so the Needs review list shows the order's customer and chat. */
export const codPrepaidOfferIntentKey = (orderId: string) => `order:${orderId}:cod_prepaid_offer`;

/** An offer is worth sending only with this much of it left (a payment link itself needs 15 minutes). */
const MIN_LEFT_MS = 30 * 60_000;
/** A link whose creation is unclear is settled by the payment sweep (every 10 minutes) before its cancel job looks at it. */
const UNCLEAR_LINK_CANCEL_MS = 30 * 60_000;

type SettledStatus = 'sent' | 'skipped' | 'failed' | 'outcome_unknown';
interface OfferRow {
  id: string; status: string; currency: string; order_due_minor: bigint; discount_minor: bigint; amount_minor: bigint; expires_at: Date;
}
type Plan =
  | { kind: 'done'; code: string }
  | { kind: 'uncertain' }
  | { kind: 'send'; offer: OfferRow; ref: string; phone: string | null; name: string; template: CartSend['template']; contactId: string; conversationId: string };

async function enqueueTx(tx: TenantTransaction, accountId: string, type: string, payload: object, dedupeKey: string, runAt: Date): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${type},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey},${runAt}) ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Wait for quiet hours to end: the same job again, at that time. Nothing else is written. Named after the job that waits, which may
 * itself be the wake-up run early by a slow clock: its own key would queue nothing.
 */
const holdTx = (tx: TenantTransaction, accountId: string, orderId: string, until: Date, jobId: string) =>
  enqueueTx(tx, accountId, COD_PREPAID_OFFER_JOB, { orderId }, `cod_prepaid:${orderId}:guard:${until.getTime()}:${jobId}`, guardWakeAt(until));

/** Record the result once. An offer that did not reach the buyer also gets its link cancelled, in the same transaction. */
async function settleOfferTx(tx: TenantTransaction, accountId: string, orderId: string, status: SettledStatus, reason: string | null, now: Date): Promise<void> {
  const changed = await tx.$queryRaw<{ reference_id: string }[]>`
    UPDATE cod_prepaid_offers SET status=${status}, reason=${reason}, sent_at=CASE WHEN ${status}='sent' THEN ${now}::timestamptz ELSE sent_at END
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND (status='pending' OR (status='outcome_unknown' AND ${status}='sent'))
    RETURNING reference_id`;
  if (!changed[0] || (status !== 'failed' && status !== 'skipped')) return;
  const [link] = await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id::text AS id, status FROM payment_links
    WHERE account_id=${accountId}::uuid AND reference_id=${changed[0].reference_id} AND status IN ('creating','created','unknown')`;
  if (link) await enqueueTx(tx, accountId, CANCEL_LINK_JOB, { linkId: link.id }, `cod_prepaid_cancel:${link.id}`,
    link.status === 'created' ? now : new Date(now.getTime() + UNCLEAR_LINK_CANCEL_MS));
}

const settleOffer = (accountId: string, orderId: string, status: SettledStatus, reason: string | null, now: Date) =>
  worker(accountId, async (tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
    await settleOfferTx(tx, accountId, orderId, status, reason, now);
  });

/** Decides everything under the order's row lock: whether the offer may be made, its fixed amounts, and where it goes. */
async function planOffer(accountId: string, orderId: string, guard: ActiveSendGuard | null, jobId: string, now: Date): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    const [order] = await tx.$queryRaw<{ id: string; external_id: string | null; source: string; status: string; currency: string; priced_at: Date | null;
      payment_method: string; paid_at: Date | null; cod_confirmation: string | null; refund_state: string; contact_id: string | null;
      conversation_id: string | null; whatsapp_config_id: string | null; total_minor: bigint | null; subtotal_minor: bigint; amount_paid_minor: bigint }[]>`
      SELECT id::text AS id, external_id, source, status, currency, priced_at, payment_method, paid_at, cod_confirmation, refund_state,
        contact_id::text AS contact_id, conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id,
        total_minor, subtotal_minor, amount_paid_minor
      FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
    if (!order) return { kind: 'done', code: 'order_missing' };
    const readOffer = async () => (await tx.$queryRaw<OfferRow[]>`SELECT id::text AS id, status, currency, order_due_minor, discount_minor, amount_minor, expires_at
      FROM cod_prepaid_offers WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid`)[0];
    let offer = await readOffer();

    if (offer) {
      const key = `${accountId}:${codPrepaidOfferIntentKey(orderId)}`;
      const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND idempotency_key=${key}`;
      if (offer.status !== 'pending') {
        // Settled. Only an unclear send can change, after an admin answered it under Needs review: "It was sent" accepts the intent,
        // "Send again" retires it (needs-review/review.ts), and every check below still applies.
        if (offer.status !== 'outcome_unknown') return { kind: 'done', code: 'already_offered' };
        if (!intent) {
          const cleared = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
            WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${key}#reviewed:`}) LIMIT 1`;
          if (!cleared[0]) return { kind: 'done', code: 'already_offered' };
          await tx.$executeRaw`UPDATE cod_prepaid_offers SET status='pending', reason=NULL WHERE account_id=${accountId}::uuid AND id=${offer.id}::uuid`;
        } else if (intent.status !== 'accepted') return { kind: 'done', code: 'already_offered' };
      }
      // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
      if (intent?.status === 'accepted') {
        await settleOfferTx(tx, accountId, orderId, 'sent', null, now);
        return { kind: 'done', code: 'sent' };
      }
      if (intent?.status === 'failed') {
        await settleOfferTx(tx, accountId, orderId, 'failed', 'provider_rejected', now);
        return { kind: 'done', code: 'provider_rejected' };
      }
      if (intent) {
        await settleOfferTx(tx, accountId, orderId, 'outcome_unknown', 'uncertain', now);
        return { kind: 'uncertain' };
      }
    }
    /** No offer is made; one already started is closed, so its link does not hold the courier back. */
    const stop = async (code: string): Promise<Plan> => {
      if (offer) await settleOfferTx(tx, accountId, orderId, 'skipped', code, now);
      return { kind: 'done', code };
    };

    const settings = codToPrepaidEnabled() ? await workerPaymentNudgesTx(tx, accountId) : null;
    if (!settings?.codPrepaid.enabled) return stop('disabled');
    if (isStoreOrderSource(order.source)) return stop('external_order');
    if (!order.priced_at || order.payment_method !== 'cod' || order.paid_at || order.status !== 'confirmed' || order.refund_state !== 'none')
      return stop('order_not_eligible');
    if (order.cod_confirmation === 'pending' || order.cod_confirmation === 'declined') return stop('cod_not_confirmed');
    if (!order.contact_id) return stop('contact_missing');
    const to = await cartSendContext(tx, accountId, { contact_id: order.contact_id, conversation_id: order.conversation_id, whatsapp_config_id: order.whatsapp_config_id });
    if (to.skip !== null) return stop(to.skip);
    const due = orderDue(order);
    const amounts = computeCodPrepaidOffer(due, settings.codPrepaid.percentBps);
    if (!amounts) return stop('no_discount');
    if (offer && (minorFromDb(offer.order_due_minor) !== due || offer.currency !== order.currency)) return stop('order_changed');
    if (offer && offer.expires_at.getTime() - now.getTime() < MIN_LEFT_MS) return stop('expired');
    if (await codShipmentExistsTx(tx, accountId, orderId)) return stop('shipment_live');
    let template: CartSend['template'] = null;
    if (!windowOpen(to.conversation, now)) {
      const setting = settings.codPrepaid.template;
      if (!setting) return stop('no_template');
      template = await loadTemplate(tx, accountId, setting.name, setting.language);
      const refusal = orderTemplateOutcome(template, to.config, 'MARKETING');
      if (refusal) return stop(refusal.reason ?? 'template_refused');
    }
    const until = guard ? quietHoldUntil(guard, to.contact.phone, now) : null;
    if (until) {
      if (offer && offer.expires_at.getTime() - until.getTime() < MIN_LEFT_MS) return stop('quiet_hours');
      await holdTx(tx, accountId, orderId, until, jobId);
      return { kind: 'done', code: 'held_quiet_hours' };
    }

    if (!offer) {
      // The discount is fixed here: a later change of the setting never changes an offer that was made.
      await tx.$executeRaw`INSERT INTO cod_prepaid_offers(id,account_id,order_id,reference_id,currency,order_due_minor,percent_bps,discount_minor,amount_minor,expires_at)
        VALUES(${randomUUID()}::uuid,${accountId}::uuid,${orderId}::uuid,${codPrepaidReference(orderId)},${order.currency},${BigInt(due)},
          ${settings.codPrepaid.percentBps},${BigInt(amounts.discountMinor)},${BigInt(amounts.amountMinor)},
          ${new Date(now.getTime() + settings.codPrepaid.validHours * 3_600_000)})
        ON CONFLICT (account_id,order_id) DO NOTHING`;
      offer = (await readOffer())!;
    }
    return { kind: 'send', offer, ref: orderReference(order), phone: to.contact.phone, name: to.contact.name || '-', template,
      contactId: to.contact.id, conversationId: to.conversation.id };
  });
}

/** The offer's payment link: its address, 'retry' when its state is not clear yet, or why there is none. */
async function offerLink(accountId: string, orderId: string, offer: OfferRow, ref: string): Promise<{ url: string } | { retry: true } | { refused: string }> {
  let result: Awaited<ReturnType<typeof createPaymentLinkRecord>>;
  try {
    result = await createPaymentLinkRecord({
      accountId, actor: { kind: 'bot' }, amountMinor: minorFromDb(offer.amount_minor)!, currency: offer.currency, description: `Order ${ref}`,
      orderId, referenceId: codPrepaidReference(orderId), expireBy: offer.expires_at,
    });
  } catch (error) {
    if (error instanceof PaymentLinkError) return { refused: error.code };
    throw error;
  }
  const { link } = result;
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE cod_prepaid_offers SET payment_link_id=${link.id}::uuid
    WHERE account_id=${accountId}::uuid AND id=${offer.id}::uuid AND payment_link_id IS NULL`);
  if (link.status === 'created' && link.short_url) return { url: link.short_url };
  if (link.status === 'creating' || link.status === 'unknown' || link.status === 'created') return { retry: true };
  return { refused: link.status === 'failed' ? `link_${result.reason ?? 'rejected'}`.slice(0, 60) : 'link_closed' };
}

/** Runs one offer job. Returns the code of what happened (tests and the log line). */
export async function handleCodPrepaidOfferJob(accountId: string, payload: { orderId: string }, meta: { jobId: string; attempts: number; maxAttempts: number }, now = new Date()): Promise<string> {
  const { orderId } = payload;
  const code = await runOffer(accountId, orderId, meta, now);
  if (code !== 'sent') console.info('[cod-prepaid] not sent', { orderId, code });
  return code;
}

async function runOffer(accountId: string, orderId: string, meta: { jobId: string; attempts: number; maxAttempts: number }, now: Date): Promise<string> {
  const lastAttempt = meta.attempts >= meta.maxAttempts;
  const guard = await loadActiveSendGuard(accountId);
  const plan = await planOffer(accountId, orderId, guard, meta.jobId, now);
  if (plan.kind === 'uncertain') {
    if (!lastAttempt) throw new UncertainDispatchError();
    return 'outcome_unknown';
  }
  if (plan.kind === 'done') return plan.code;
  const { offer, ref, template, contactId } = plan;

  const link = await offerLink(accountId, orderId, offer, ref);
  if ('refused' in link) {
    await settleOffer(accountId, orderId, 'failed', link.refused, now);
    return link.refused;
  }
  if ('retry' in link) {
    // Never made again blindly: the next attempt looks the reference up at the provider first (links.ts).
    if (!lastAttempt) throw new Error('Payment link of the offer is not ready');
    await settleOffer(accountId, orderId, 'failed', 'link_unknown', now);
    return 'link_unknown';
  }

  const key = codPrepaidOfferIntentKey(orderId);
  let reserved = false;
  if (template && guard) {
    // Only a template counts against the weekly limit; a reply inside the customer's own window does not.
    const verdict = await checkSendGuard({ accountId, contactId, phone: plan.phone, category: 'MARKETING', key, source: 'store_rule', now, guard });
    if (verdict.kind === 'skip') {
      await settleOffer(accountId, orderId, 'skipped', verdict.reason, now);
      return verdict.reason;
    }
    if (verdict.kind === 'hold') {
      if (offer.expires_at.getTime() - verdict.until.getTime() < MIN_LEFT_MS) {
        await settleOffer(accountId, orderId, 'skipped', 'quiet_hours', now);
        return 'quiet_hours';
      }
      await worker(accountId, (tx) => holdTx(tx, accountId, orderId, verdict.until, meta.jobId));
      return 'held_quiet_hours';
    }
    reserved = verdict.reserved;
  }

  const money = (minor: bigint) => formatMoney(minor, offer.currency);
  const [save, amount, total] = [money(offer.discount_minor), money(offer.amount_minor), money(offer.order_due_minor)];
  let stopped = () => false;
  try {
    await dispatchCartMessage(accountId, key, {
      contactId, conversationId: plan.conversationId, template,
      text: template ? null : getT('OrderNotices')('codPrepaidOffer', { ref, save, amount, total, url: link.url }),
      // {{1}} customer name, {{2}} order, {{3}} what they save, {{4}} what they pay now, {{5}} the payment link.
      values: [plan.name, ref, save, amount, link.url],
    }, (send) => {
      const watched = watchSend(send);
      stopped = watched.stopped;
      return async () => {
        try {
          return await watched.send();
        } catch (error) {
          // Refused, not unclear: stopped by the sender's own checks. An opt-out is a refusal already.
          if (stopped() && !isConsentSuppressed(error)) throw new NotDispatchedError((error as Error).name);
          throw error;
        }
      };
    });
  } catch (error) {
    if (reserved) {
      // The slot of the weekly limit goes back when nothing left: refused, stopped by the sender's own checks (a person took the
      // chat over, the workspace is suspended), or ended before the send was claimed. After an unclear send it stays taken.
      await releaseUnsent(accountId, key, error, stopped());
      await releaseUntried(accountId, key);
    }
    if (error instanceof UncertainDispatchError) {
      // It may have arrived, so the link stays payable.
      await settleOffer(accountId, orderId, 'outcome_unknown', 'uncertain', now);
      if (!lastAttempt) throw error;
      return 'outcome_unknown';
    }
    if (stopped() && error instanceof NotDispatchedError) {
      const code = error.message === 'WorkspaceSuspendedError' ? 'workspace_suspended' : 'bot_paused';
      await settleOffer(accountId, orderId, 'skipped', code, now);
      return code;
    }
    if (!rejectedByProvider(error)) throw error; // the intent decides on the next attempt
    const [status, reason] = isConsentSuppressed(error) ? ['skipped', 'opted_out'] as const : ['failed', 'provider_rejected'] as const;
    await settleOffer(accountId, orderId, status, reason, now);
    return reason;
  }
  await settleOffer(accountId, orderId, 'sent', null, now);
  return 'sent';
}
