/**
 * v3.1-f: the job behind an unanswered cash-on-delivery question (commerce.cod_followup), in two steps.
 *
 * reminder: queued in the transaction that records the question as sent. One reminder per order (order_messages kind
 *   'cod_reminder', intent order:<id>:cod_reminder), sent like the question itself: buttons inside the customer window, else the
 *   workspace's cod_confirm template. The answer is read again directly before the provider call. Recording its result, whatever
 *   it is, queues the last step.
 * final: still no answer. The order is tagged cod_unconfirmed and, only when the workspace chose it and every condition of
 *   codAutoCancelRefusal holds under the order's row lock, cancelled: here for an order of our own shop, through its store for
 *   WooCommerce (commerce.store_cod_cancel). The customer's tap takes the same lock, so an answer is never lost: either the final
 *   step sees it and stops, or the tap finds the cancel and is recorded as a late answer (cart-followup-jobs.ts).
 *
 * Staff keep an order out of this with the tag cod_confirmed, by releasing it from On hold in WooCommerce, by writing to the customer
 * or by changing the order.
 * An unclear reminder is recorded for staff (Needs review) and never sent again by itself. Logs carry ids and codes only.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { isExternalOrderSource } from '@/lib/integrations/external-orders';
import { isWooOnHold, wooCodConfirmEnabled } from '@/lib/integrations/woocommerce/cod';
import { NotDispatchedError, REFUSED_BEFORE_SENDING, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { getT } from '@/lib/i18n/translate';
import { codShipmentExistsTx, openPrepaidOfferTx, paidUnbookedLinkTx } from '@/lib/payments/cod-prepaid-rules';
import { isConsentSuppressed, suppressedReason } from '@/lib/whatsapp/bot-pause-error';
import {
  codConfirmPayload, codSendPlanTx, rejectedByProvider, sendCodPlan, type CodOrderRow, type CodSendPlan,
} from './cart-followup-jobs';
import {
  codAutoCancelRefusal, codCancelRoute, codFollowupEnabled, COD_FOLLOWUP_LIMITS, codFollowupSettingsTx, codQuestionTx, codReminderIntentKey, minutesAfter,
  queueCodFinalTx, setCodTagTx, staffConfirmedCod, STORE_COD_CANCEL_JOB, type CodCancelRoute, type CodFollowupStep,
} from './cod-followup-rules';
import { worker, type Outcome } from './order-followup';
import { systemCancelUnconfirmedCodTx } from './order-lifecycle';

export interface CodFollowupJobPayload { orderId: string; step: CodFollowupStep }
type Meta = { attempts: number; maxAttempts: number };

interface FollowupOrder extends CodOrderRow { paid_at: Date | null; amount_paid: number; refund_state: string; tags: string[] }

async function lockCodOrderTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<FollowupOrder | null> {
  const [order] = await tx.$queryRaw<FollowupOrder[]>`
    SELECT id::text AS id, source, external_id, external_number, external_store_id, external_status, status, payment_method, cod_confirmation,
      contact_id::text AS contact_id, conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id, created_at,
      paid_at, COALESCE(amount_paid_minor,0)::float8 AS amount_paid, refund_state, tags
    FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
  return order ?? null;
}

const isOpen = (order: Pick<FollowupOrder, 'source' | 'status' | 'external_status'>) => ['new', 'confirmed'].includes(order.status) || isWooOnHold(order);

/** A WooCommerce order is only tagged while its store can neither be asked nor written to (WOOCOMMERCE_COD_CONFIRM_ENABLED off). */
const routeOf = (source: string): CodCancelRoute => {
  const route = codCancelRoute(source);
  return route === 'woocommerce' && !wooCodConfirmEnabled() ? 'tag_only' : route;
};

interface LedgerRow { status: string; resolved_at: Date | null; updated_at: Date }
async function reminderLedgerTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<LedgerRow | null> {
  const [row] = await tx.$queryRaw<LedgerRow[]>`SELECT status, resolved_at, updated_at FROM order_messages
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind='cod_reminder'`;
  return row ?? null;
}

async function reminderIntentTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<{ status: string; last_error: string | null } | null> {
  const [intent] = await tx.$queryRaw<{ status: string; last_error: string | null }[]>`SELECT status, last_error FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${codReminderIntentKey(orderId)}`}`;
  return intent ?? null;
}

const eventTx = (tx: TenantTransaction, accountId: string, orderId: string, kind: string, detail: string | null = null) =>
  tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor) VALUES(${accountId}::uuid,${orderId}::uuid,${kind},${detail},'system')`;

/** The last step ran: it wrote the cod_unconfirmed event and never does anything again. */
async function endedTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM order_events
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind='cod_unconfirmed' LIMIT 1`;
  return rows.length > 0;
}

/** The reminder inside the window: the question's own buttons under another text, which names the cancel only when there will be one. */
export function codReminderPayload(orderId: string, ref: string, cancelWarning: boolean): ReturnType<typeof codConfirmPayload> {
  return { ...codConfirmPayload(orderId, ref), body: getT('OrderNotices')(cancelWarning ? 'codReminderBodyCancel' : 'codReminderBody', { ref }) };
}

/** Records how the reminder went and queues the last step, in one transaction. */
async function settleReminder(accountId: string, orderId: string, outcome: Outcome, now: Date): Promise<void> {
  await worker(accountId, async (tx) => {
    await tx.$executeRaw`INSERT INTO order_messages(account_id,order_id,kind,status,reason)
      VALUES(${accountId}::uuid,${orderId}::uuid,'cod_reminder',${outcome.status},${outcome.reason})
      ON CONFLICT(account_id,order_id,kind) DO UPDATE SET status=EXCLUDED.status,reason=EXCLUDED.reason,updated_at=now()
      WHERE order_messages.resolved_at IS NULL`;
    const settings = await codFollowupSettingsTx(tx, accountId);
    await queueCodFinalTx(tx, accountId, orderId, minutesAfter(now, settings?.finalGapMinutes ?? COD_FOLLOWUP_LIMITS.finalDefault));
  });
}

type ReminderPlan = { kind: 'stop'; code: string } | { kind: 'go'; plan: CodSendPlan; cancelWarning: boolean; retryRefused: boolean };

async function planReminder(accountId: string, orderId: string, now: Date): Promise<ReminderPlan> {
  return worker(accountId, async (tx): Promise<ReminderPlan> => {
    const stop = (code: string): ReminderPlan => ({ kind: 'stop', code });
    const order = await lockCodOrderTx(tx, accountId, orderId);
    if (!order) return stop('order_missing');
    const settings = await codFollowupSettingsTx(tx, accountId);
    if (!settings?.enabled) return stop('disabled');
    if (order.payment_method !== 'cod' || order.cod_confirmation !== 'pending' || order.paid_at || !isOpen(order)) return stop('not_waiting');
    if (staffConfirmedCod(order)) return stop('staff_confirmed');
    const route = routeOf(order.source);
    if (isExternalOrderSource(order.source) && route !== 'woocommerce') return stop('store_order');
    const question = await codQuestionTx(tx, accountId, orderId);
    if (!question) return stop('question_not_sent');
    if (question.storeConfirmed) return stop('staff_confirmed');
    const reminder = await reminderLedgerTx(tx, accountId, orderId);
    if (reminder?.status === 'sent' || reminder?.resolved_at) {
      await queueCodFinalTx(tx, accountId, orderId, minutesAfter(now, settings.finalGapMinutes));
      return stop('already_sent');
    }
    // Once the customer or staff wrote, or the last step ran (a reminder sent again later from Needs review), there will be no
    // automatic cancel, so the reminder does not announce one.
    const since = await sinceQuestionTx(tx, accountId, order, question.askedAt);
    const cancelWarning = settings.autoCancel && route !== 'tag_only' && !since.customer && !since.staff && !(await endedTx(tx, accountId, orderId));
    const settle = (outcome: Outcome, uncertain?: boolean): ReminderPlan => ({ kind: 'go', cancelWarning, retryRefused: false, plan: { kind: 'settle', outcome, uncertain } });
    const intent = await reminderIntentTx(tx, accountId, orderId);
    // Refused before the provider and not recorded (the last check could not read): nothing was sent, so it is planned again.
    const retryRefused = !reminder && intent?.status === 'failed' && intent.last_error === REFUSED_BEFORE_SENDING;
    if (intent?.status === 'accepted') return settle({ status: 'sent', reason: null });
    if (intent?.status === 'failed' && !retryRefused) return settle({ status: 'failed', reason: 'provider_rejected' });
    if (intent && !retryRefused) return settle({ status: 'outcome_unknown', reason: 'uncertain' }, true);
    return { kind: 'go', cancelWarning, retryRefused, plan: await codSendPlanTx(tx, accountId, order, now) };
  });
}

async function runReminder(accountId: string, orderId: string, meta: Meta, now: Date): Promise<string> {
  const planned = await planReminder(accountId, orderId, now);
  if (planned.kind === 'stop') return planned.code;
  const { plan } = planned;
  const settle = async (outcome: Outcome): Promise<string> => {
    await settleReminder(accountId, orderId, outcome, now);
    return outcome.reason ?? outcome.status;
  };
  const uncertain = async (): Promise<string> => {
    const code = await settle({ status: 'outcome_unknown', reason: 'uncertain' });
    if (meta.attempts < meta.maxAttempts) throw new UncertainDispatchError();
    return code;
  };
  if (plan.kind === 'settle') return plan.uncertain ? uncertain() : settle(plan.outcome);

  let answered = false, checkFailed = false;
  // Directly before the provider call: an answer (or a payment, or a cancel) since the plan means nothing is sent.
  const beforeSend = async () => {
    const { order, question } = await worker(accountId, async (tx) => {
      const [row] = await tx.$queryRaw<Pick<FollowupOrder, 'source' | 'status' | 'external_status' | 'cod_confirmation' | 'paid_at' | 'tags'>[]>`
        SELECT source, status, external_status, cod_confirmation, paid_at, tags FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
      return { order: row, question: await codQuestionTx(tx, accountId, orderId) };
    })
      .catch(() => {
        checkFailed = true;
        throw new NotDispatchedError('cod_check_failed'); // nothing was sent: a refusal, not an unclear send
      });
    if (order && order.cod_confirmation === 'pending' && !order.paid_at && isOpen(order) && !staffConfirmedCod(order) && !question?.storeConfirmed) return;
    answered = true;
    throw new NotDispatchedError('cod_answered');
  };
  try {
    const refused = await sendCodPlan(accountId, orderId, codReminderIntentKey(orderId), plan, {
      ...(plan.kind === 'buttons' ? { payload: codReminderPayload(orderId, plan.ref, planned.cancelWarning) } : {}), beforeSend, retryRejected: planned.retryRefused,
    });
    return settle(refused ?? { status: 'sent', reason: null });
  } catch (error) {
    if (answered) return settle({ status: 'skipped', reason: 'answered' });
    if (error instanceof UncertainDispatchError) return uncertain();
    if (checkFailed) throw error; // the job tries again
    if (rejectedByProvider(error)) return settle(isConsentSuppressed(error) ? { status: 'skipped', reason: suppressedReason(error, 'opted_out') } : { status: 'failed', reason: 'provider_rejected' });
    throw error;
  }
}

/**
 * Since the question: the customer wrote in any of their chats (an order without its contact cannot tell, so it counts as yes), or
 * a team member wrote to them or changed the order.
 */
async function sinceQuestionTx(tx: TenantTransaction, accountId: string, order: FollowupOrder, askedAt: Date): Promise<{ customer: boolean; staff: boolean }> {
  if (!order.contact_id) return { customer: true, staff: false };
  // Message times are whole seconds.
  const [row] = await tx.$queryRaw<{ customer: boolean; staff: boolean }[]>`
    WITH q AS (SELECT ${askedAt}::timestamptz AS asked),
    wrote AS (SELECT DISTINCT m.sender_type FROM q, messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE c.account_id=${accountId}::uuid AND c.contact_id=${order.contact_id}::uuid AND m.sender_type IN ('customer','agent') AND m.created_at >= date_trunc('second', q.asked))
    SELECT EXISTS (SELECT 1 FROM wrote WHERE sender_type='customer') AS customer,
      EXISTS (SELECT 1 FROM wrote WHERE sender_type='agent') OR EXISTS (SELECT 1 FROM q, order_events e
        WHERE e.account_id=${accountId}::uuid AND e.order_id=${order.id}::uuid AND e.actor='staff' AND e.created_at > q.asked) AS staff`;
  return row ?? { customer: true, staff: true };
}

async function runFinal(accountId: string, orderId: string, now: Date): Promise<string> {
  return worker(accountId, async (tx) => {
    const order = await lockCodOrderTx(tx, accountId, orderId);
    if (!order) return 'order_missing';
    const settings = await codFollowupSettingsTx(tx, accountId);
    if (!settings?.enabled) return 'disabled';
    if (await endedTx(tx, accountId, orderId)) return 'already_ended';
    if (order.payment_method !== 'cod' || order.cod_confirmation !== 'pending') return 'not_waiting';
    if (staffConfirmedCod(order)) return 'staff_confirmed';
    const question = await codQuestionTx(tx, accountId, orderId);
    if (!question) return 'question_not_sent';
    if (question.storeConfirmed) return 'staff_confirmed';
    const reminder = await reminderLedgerTx(tx, accountId, orderId);
    const reminderSent = reminder !== null && (reminder.status === 'sent' || (await reminderIntentTx(tx, accountId, orderId))?.status === 'accepted');
    if (reminderSent) {
      // The reminder went out later than planned (sent again from Needs review): the customer still gets the whole gap.
      const due = minutesAfter(new Date(reminder.updated_at), settings.finalGapMinutes);
      if (due.getTime() > now.getTime() + 60_000) {
        await queueCodFinalTx(tx, accountId, orderId, due, String(due.getTime()));
        return 'held';
      }
    }
    const route = routeOf(order.source);
    const since = await sinceQuestionTx(tx, accountId, order, question.askedAt);
    const refusal = codAutoCancelRefusal({
      autoCancel: settings.autoCancel, route, questionSent: true, reminderSent,
      customerReplied: since.customer, staffHandled: since.staff,
      orderOpen: isOpen(order),
      // Also a payment link that is paid at the provider and not booked here yet: cancelling now would leave the buyer's money without an order.
      paid: order.paid_at !== null || order.amount_paid !== 0 || order.refund_state !== 'none' || await paidUnbookedLinkTx(tx, accountId, orderId),
      shipmentLive: await codShipmentExistsTx(tx, accountId, orderId), prepaidOfferOpen: (await openPrepaidOfferTx(tx, accountId, orderId)) !== null,
    });
    await setCodTagTx(tx, accountId, orderId, 'cod_unconfirmed');
    await eventTx(tx, accountId, orderId, 'cod_unconfirmed', refusal === 'auto_cancel_off' ? null : refusal);
    if (refusal) return refusal;
    if (route === 'own') {
      if ((await systemCancelUnconfirmedCodTx(tx, accountId, orderId)) === 'conflict') return 'conflict';
      await eventTx(tx, accountId, orderId, 'cod_auto_cancelled');
      await setCodTagTx(tx, accountId, orderId, 'cod_cancelled');
      return 'cancelled';
    }
    // Only the store changes its own order; its webhook then moves our copy.
    await eventTx(tx, accountId, orderId, 'cod_auto_cancel_requested');
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${STORE_COD_CANCEL_JOB},${accountId}::uuid,${JSON.stringify({ orderId })}::jsonb,${`store_cod_cancel:${orderId}`},8)
      ON CONFLICT(dedupe_key) DO NOTHING`;
    return 'cancel_requested';
  });
}

/** Runs one step. Returns a code for tests and logs; safe to repeat. */
export async function handleCodFollowupJob(accountId: string, payload: CodFollowupJobPayload, meta: Meta, now = new Date()): Promise<string> {
  if (!codFollowupEnabled()) return 'switch_off';
  return payload.step === 'reminder' ? runReminder(accountId, payload.orderId, meta, now) : runFinal(accountId, payload.orderId, now);
}
