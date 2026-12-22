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
 * An unclear reminder is recorded for staff (Needs review) and never sent again by itself. Logs carry ids and codes only.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { isExternalOrderSource } from '@/lib/integrations/external-orders';
import { isWooOnHold, wooCodConfirmEnabled } from '@/lib/integrations/woocommerce/cod';
import { NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { getT } from '@/lib/i18n/translate';
import { codShipmentExistsTx, openPrepaidOfferTx } from '@/lib/payments/cod-prepaid-rules';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import {
  codConfirmIntentKey, codConfirmPayload, codSendPlanTx, rejectedByProvider, sendCodPlan, type CodOrderRow, type CodSendPlan,
} from './cart-followup-jobs';
import {
  codAutoCancelRefusal, codCancelRoute, codFollowupEnabled, COD_FOLLOWUP_LIMITS, codFollowupSettingsTx, codReminderIntentKey, minutesAfter,
  queueCodFinalTx, setCodTagTx, STORE_COD_CANCEL_JOB, type CodCancelRoute, type CodFollowupStep,
} from './cod-followup-rules';
import { worker, type Outcome } from './order-followup';
import { systemCancelUnconfirmedCodTx } from './order-lifecycle';

export interface CodFollowupJobPayload { orderId: string; step: CodFollowupStep }
type Meta = { attempts: number; maxAttempts: number };

interface FollowupOrder extends CodOrderRow { paid_at: Date | null; amount_paid: number; refund_state: string }

async function lockCodOrderTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<FollowupOrder | null> {
  const [order] = await tx.$queryRaw<FollowupOrder[]>`
    SELECT id::text AS id, source, external_id, external_number, external_store_id, external_status, status, payment_method, cod_confirmation,
      contact_id::text AS contact_id, conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id, created_at,
      paid_at, COALESCE(amount_paid_minor,0)::float8 AS amount_paid, refund_state
    FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
  return order ?? null;
}

const isOpen = (order: Pick<FollowupOrder, 'source' | 'status' | 'external_status'>) => ['new', 'confirmed'].includes(order.status) || isWooOnHold(order);

/** A WooCommerce order is only tagged while its store can neither be asked nor written to (WOOCOMMERCE_COD_CONFIRM_ENABLED off). */
const routeOf = (source: string): CodCancelRoute => {
  const route = codCancelRoute(source);
  return route === 'woocommerce' && !wooCodConfirmEnabled() ? 'tag_only' : route;
};

interface LedgerRow { status: string; resolved_at: Date | null; created_at: Date; updated_at: Date }
async function ledgerTx(tx: TenantTransaction, accountId: string, orderId: string, kind: 'cod_confirm' | 'cod_reminder'): Promise<LedgerRow | null> {
  const [row] = await tx.$queryRaw<LedgerRow[]>`SELECT status, resolved_at, created_at, updated_at FROM order_messages
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind=${kind}`;
  return row ?? null;
}

async function intentStatusTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${codReminderIntentKey(orderId)}`}`;
  return intent?.status ?? null;
}

const eventTx = (tx: TenantTransaction, accountId: string, orderId: string, kind: string, detail: string | null = null) =>
  tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor) VALUES(${accountId}::uuid,${orderId}::uuid,${kind},${detail},'system')`;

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

type ReminderPlan = { kind: 'stop'; code: string } | { kind: 'go'; plan: CodSendPlan; cancelWarning: boolean };

async function planReminder(accountId: string, orderId: string, now: Date): Promise<ReminderPlan> {
  return worker(accountId, async (tx): Promise<ReminderPlan> => {
    const stop = (code: string): ReminderPlan => ({ kind: 'stop', code });
    const order = await lockCodOrderTx(tx, accountId, orderId);
    if (!order) return stop('order_missing');
    const settings = await codFollowupSettingsTx(tx, accountId);
    if (!settings?.enabled) return stop('disabled');
    if (order.payment_method !== 'cod' || order.cod_confirmation !== 'pending' || order.paid_at || !isOpen(order)) return stop('not_waiting');
    const route = routeOf(order.source);
    if (isExternalOrderSource(order.source) && route !== 'woocommerce') return stop('store_order');
    if ((await ledgerTx(tx, accountId, orderId, 'cod_confirm'))?.status !== 'sent') return stop('question_not_sent');
    const reminder = await ledgerTx(tx, accountId, orderId, 'cod_reminder');
    if (reminder?.status === 'sent' || reminder?.resolved_at) {
      await queueCodFinalTx(tx, accountId, orderId, minutesAfter(now, settings.finalGapMinutes));
      return stop('already_sent');
    }
    const cancelWarning = settings.autoCancel && route !== 'tag_only';
    const settle = (outcome: Outcome, uncertain?: boolean): ReminderPlan => ({ kind: 'go', cancelWarning, plan: { kind: 'settle', outcome, uncertain } });
    const intent = await intentStatusTx(tx, accountId, orderId);
    if (intent === 'accepted') return settle({ status: 'sent', reason: null });
    if (intent === 'failed') return settle({ status: 'failed', reason: 'provider_rejected' });
    if (intent) return settle({ status: 'outcome_unknown', reason: 'uncertain' }, true);
    return { kind: 'go', cancelWarning, plan: await codSendPlanTx(tx, accountId, order, now) };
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

  let answered = false;
  // Directly before the provider call: an answer (or a payment, or a cancel) since the plan means nothing is sent.
  const beforeSend = async () => {
    const [order] = await worker(accountId, (tx) => tx.$queryRaw<Pick<FollowupOrder, 'source' | 'status' | 'external_status' | 'cod_confirmation' | 'paid_at'>[]>`
      SELECT source, status, external_status, cod_confirmation, paid_at FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`);
    if (order && order.cod_confirmation === 'pending' && !order.paid_at && isOpen(order)) return;
    answered = true;
    throw new NotDispatchedError('cod_answered');
  };
  try {
    const refused = await sendCodPlan(accountId, orderId, codReminderIntentKey(orderId), plan, {
      ...(plan.kind === 'buttons' ? { payload: codReminderPayload(orderId, plan.ref, planned.cancelWarning) } : {}), beforeSend,
    });
    return settle(refused ?? { status: 'sent', reason: null });
  } catch (error) {
    if (answered) return settle({ status: 'skipped', reason: 'answered' });
    if (error instanceof UncertainDispatchError) return uncertain();
    if (rejectedByProvider(error)) return settle(isConsentSuppressed(error) ? { status: 'skipped', reason: 'opted_out' } : { status: 'failed', reason: 'provider_rejected' });
    throw error;
  }
}

/** The customer wrote in any of their chats since the question. An order without its contact cannot tell, so it counts as yes. */
async function customerRepliedTx(tx: TenantTransaction, accountId: string, order: FollowupOrder, question: LedgerRow): Promise<boolean> {
  if (!order.contact_id) return true;
  // From the start of the send, not from its record, which is written a little later. Message times are whole seconds.
  const [row] = await tx.$queryRaw<{ wrote: boolean }[]>`SELECT EXISTS (SELECT 1 FROM messages m
    JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE c.account_id=${accountId}::uuid AND c.contact_id=${order.contact_id}::uuid AND m.sender_type='customer'
      AND m.created_at >= date_trunc('second', LEAST(${question.created_at}::timestamptz, (SELECT i.created_at FROM outbound_intents i
        WHERE i.account_id=${accountId}::uuid AND i.idempotency_key=${`${accountId}:${codConfirmIntentKey(order.id)}`})))) AS wrote`;
  return row?.wrote !== false;
}

async function runFinal(accountId: string, orderId: string, now: Date): Promise<string> {
  return worker(accountId, async (tx) => {
    const order = await lockCodOrderTx(tx, accountId, orderId);
    if (!order) return 'order_missing';
    const settings = await codFollowupSettingsTx(tx, accountId);
    if (!settings?.enabled) return 'disabled';
    const [ended] = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM order_events
      WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind='cod_unconfirmed' LIMIT 1`;
    if (ended) return 'already_ended';
    if (order.payment_method !== 'cod' || order.cod_confirmation !== 'pending') return 'not_waiting';
    const question = await ledgerTx(tx, accountId, orderId, 'cod_confirm');
    if (question?.status !== 'sent') return 'question_not_sent';
    const reminder = await ledgerTx(tx, accountId, orderId, 'cod_reminder');
    const reminderSent = reminder !== null && (reminder.status === 'sent' || (await intentStatusTx(tx, accountId, orderId)) === 'accepted');
    if (reminderSent) {
      // The reminder went out later than planned (sent again from Needs review): the customer still gets the whole gap.
      const due = minutesAfter(new Date(reminder.updated_at), settings.finalGapMinutes);
      if (due.getTime() > now.getTime() + 60_000) {
        await queueCodFinalTx(tx, accountId, orderId, due, String(due.getTime()));
        return 'held';
      }
    }
    const route = routeOf(order.source);
    const refusal = codAutoCancelRefusal({
      autoCancel: settings.autoCancel, route, questionSent: true, reminderSent,
      customerReplied: await customerRepliedTx(tx, accountId, order, question),
      orderOpen: isOpen(order), paid: order.paid_at !== null || order.amount_paid !== 0 || order.refund_state !== 'none',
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
