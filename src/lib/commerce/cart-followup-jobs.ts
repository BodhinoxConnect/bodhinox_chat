/**
 * Store plan Phase 3, package 2: the jobs and the inbound reply behind the
 * abandoned-cart reminder (commerce.abandoned_cart) and the COD confirmation
 * (commerce.cod_confirm, and the customer's Yes / Cancel tap).
 *
 * Same pipeline as the order notices (order-followup.ts): every refusal is
 * decided before dispatchOnce and recorded (the session's reminder_skip, or the
 * order_messages ledger row 'cod_confirm'), the send goes through dispatchOnce
 * with a stable key and an uncertain outcome is recorded for staff, never
 * re-sent. Free text or buttons only inside the customer window (< 23 h);
 * outside it the workspace's approved template of the notice kind
 * (abandoned_cart: MARKETING, cod_confirm: UTILITY); none set -> not sent.
 *
 * With a saved series (v1.4-a, CART_REMINDER_SERIES_ENABLED) the reminder has up
 * to three steps, one row each in storefront_session_reminders. A settled row is
 * never sent again, step N+1 is queued only in the transaction that settles step
 * N as sent, and every step repeats all the checks. Otherwise the code path of
 * the one reminder runs as before.
 *
 * The COD confirmation also serves a WooCommerce order whose store asks (v1.4-d, WOOCOMMERCE_COD_CONFIRM_ENABLED): the
 * buyer may have no chat yet, the template must have two quick replies (they carry the order's answers), and the answer
 * is queued for the store.
 *
 * v3.1-f (COD_FOLLOWUP_ENABLED, then per workspace): recording the question as sent queues one reminder (cod-followup.ts, which
 * reuses codSendPlanTx and sendCodPlan), an answer sets the order's cod_* tag, and an answer after the automatic cancel is
 * recorded for staff (cod_late_answer) and never changes the order.
 * Logs carry ids and codes only: no phone numbers, message text, discount codes or carts.
 */
import { botPausedSql } from '@/lib/inbox/spam/config';
import { isExternalOrderSource } from '@/lib/integrations/external-orders';
import { codTemplateButtons, isWooOnHold, queueStoreCodAnswerTx, wooCodConfirmEnabled } from '@/lib/integrations/woocommerce/cod';
import { emitDomainEvent } from '@/lib/events/emit';
import { createAdminClient } from '@/lib/data/admin';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { queueCodPrepaidOfferTx } from '@/lib/payments/cod-prepaid-rules';
import { isSuspended } from '@/lib/billing/suspension';
import { engineSendInteractive, engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import type { TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { Prisma } from '@prisma/client';
import { getT } from '@/lib/i18n/translate';
import { watchSend } from '@/lib/send-guard/guard';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import {
  abandonedCartSkip, cartStepDueAt, codConfirmButtonId, codTransition, isCodConfirmation, parseCodConfirmReply, queueCartStepTx,
} from './cart-followups';
import { codConfirmIntentKey, codFollowupActiveTx, codFollowupEnabled, codLateReplyIntentKey, queueCodReminderTx, setCodTagTx } from './cod-followup-rules';
import { cartReminderSeriesEnabled, CART_SERIES_LIMITS, type CartSeriesStep, type CartStepStatus } from './cart-series-config';
import { findCouponTx, issueAutoCouponTx } from './coupons';
import { loadCartSeriesTx } from './marketing-settings';
import {
  consentRefusal, followupBodyValues, loadTemplate, noticeTemplate, NOTICE_TEMPLATE_CATEGORY, OPEN_WINDOW_MS, orderReference,
  orderTemplateOutcome, worker, type Outcome, type TemplateRow,
} from './order-followup';
import { storeOrderNumber } from './store-order';
import { linkMessageText } from './storefront';
import { sessionLinkTx } from './shop-session-link';

export interface ContactRow {
  id: string; name: string | null; phone: string | null; wa_user_id: string | null; blocked_at: Date | null; opted_out_at: Date | null;
}

export interface ConversationRow {
  id: string; whatsapp_config_id: string | null; channel: string; bot_paused: boolean; last_customer_at: Date | null;
}

/**
 * The contact's conversation to write in: the preferred one first, else their most recent WhatsApp one. A chat in Spam reads
 * as paused, so it gets no marketing; `orderNotice` reads only an agent's pause, because order notices still go there.
 */
export async function pickConversation(tx: TenantTransaction, accountId: string, contactId: string, preferred: string | null,
  orderNotice = false): Promise<ConversationRow | null> {
  const [row] = await tx.$queryRaw<ConversationRow[]>`
    SELECT c.id::text AS id, c.whatsapp_config_id::text AS whatsapp_config_id, c.channel, ${orderNotice ? Prisma.sql`c.bot_paused` : botPausedSql('c')},
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
        AND m.sender_type='customer') AS last_customer_at
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.contact_id=${contactId}::uuid
      AND (c.channel='whatsapp' OR c.id=${preferred}::uuid)
    ORDER BY (c.id=${preferred}::uuid) DESC NULLS LAST, last_customer_at DESC NULLS LAST, c.created_at DESC LIMIT 1`;
  return row ?? null;
}

export const windowOpen = (c: ConversationRow, now: Date) =>
  c.last_customer_at !== null && now.getTime() - new Date(c.last_customer_at).getTime() < OPEN_WINDOW_MS;

export const rejectedByProvider = (error: unknown) => isConsentSuppressed(error) // refused before the provider (v1.1-i): as final, never an unclear send
  || (error instanceof Error && error.name === 'TemplateSendRefusedError') // likewise: a template this sender may not use
  || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500);

const STOP_REASONS = { BotRepliesPausedError: 'bot_paused', WorkspaceSuspendedError: 'workspace_suspended' } as const;

/**
 * A send for dispatchOnce: one the sender's own checks stopped before WhatsApp was called (a person took the chat over, the
 * workspace was suspended) is a refusal, not an unclear outcome. An opt-out is a refusal already. stopReason reads why.
 */
export function refuseStopped<T>(send: () => Promise<T>): () => Promise<T> {
  const watched = watchSend(send);
  return async () => {
    try {
      return await watched.send();
    } catch (error) {
      if (watched.stopped() && !isConsentSuppressed(error)) throw new NotDispatchedError((error as Error).name);
      throw error;
    }
  };
}
export const stopReason = (error: unknown): (typeof STOP_REASONS)[keyof typeof STOP_REASONS] | null =>
  (error instanceof NotDispatchedError ? STOP_REASONS[error.message as keyof typeof STOP_REASONS] ?? null : null);

/** An earlier send under this key was unclear and an admin pressed "Send again" (needs-review/review.ts): the person may have that one. */
export async function earlierUnclearTx(tx: TenantTransaction, accountId: string, key: string): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${accountId}:${key}#reviewed:`}) LIMIT 1`).length > 0;
}

/** How a send that our own checks stopped is recorded: as not sent, but never over an earlier unclear one. Null after any other error. */
export async function stopOutcome(accountId: string, key: string, error: unknown):
  Promise<{ status: 'skipped'; reason: string } | { status: 'outcome_unknown'; reason: 'uncertain' } | null> {
  const reason = stopReason(error);
  if (!reason) return null;
  return await worker(accountId, (tx) => earlierUnclearTx(tx, accountId, key)) ? { status: 'outcome_unknown', reason: 'uncertain' } : { status: 'skipped', reason };
}

// ---------------------------------------------------------------------------
// Abandoned cart

export interface AbandonedCartJobPayload { sessionId: string; /** The step of a series; absent = 1. */ step?: number;
  /** An admin said the unclear one reminder went out: record it, send nothing. */ confirmed?: boolean }

export type CartSend = { contactId: string; conversationId: string; text: string | null; template: TemplateRow | null; values: string[] };
type CartPlan =
  | { kind: 'done' }
  | { kind: 'skip'; reason: string }
  | { kind: 'sent' }
  | ({ kind: 'send' } & CartSend);

/** Step 1 keeps the key of the one reminder, so turning the series on or off can never send it twice. */
export const abandonedCartIntentKey = (sessionId: string, step = 1) =>
  (step === 1 ? `session:${sessionId}:abandoned_cart` : `session:${sessionId}:abandoned_cart:${step}`);

/** Who and where a marketing message goes, or why it may not (consent, block, suspension, an agent's takeover, the number). */
export async function cartSendContext(tx: TenantTransaction, accountId: string,
  session: { contact_id: string; conversation_id: string | null; whatsapp_config_id: string | null }) {
  const [contact] = await tx.$queryRaw<ContactRow[]>`
    SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at FROM contacts
    WHERE account_id=${accountId}::uuid AND id=${session.contact_id}::uuid`;
  if (!contact) return { skip: 'contact_missing' } as const;
  // A marketing message: any opt-out (not only one after the purchase) and a block refuse it.
  const consent = consentRefusal(contact, new Date(0));
  if (consent) return { skip: consent };
  if (await isSuspended(tx, accountId)) return { skip: 'workspace_suspended' } as const;
  if (!resolveContactSendTarget(contact)) return { skip: 'no_address' } as const;
  const conversation = await pickConversation(tx, accountId, contact.id, session.conversation_id);
  if (!conversation) return { skip: 'no_conversation' } as const;
  // Not a service message: an agent's takeover of the chat holds it back.
  if (conversation.bot_paused) return { skip: 'bot_paused' } as const;
  let config;
  try {
    assertWhatsAppConversation(conversation);
    config = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id ?? session.whatsapp_config_id);
  } catch (error) {
    if (error instanceof NoNumberError) return { skip: 'number_unavailable' } as const;
    throw error;
  }
  if (isNumberDisconnected(config)) return { skip: 'number_unavailable' } as const;
  return { skip: null, contact, conversation, config };
}

async function planAbandonedCart(accountId: string, sessionId: string, now: Date): Promise<CartPlan> {
  return worker(accountId, async (tx): Promise<CartPlan> => {
    const [session] = await tx.$queryRaw<{ id: string; contact_id: string; conversation_id: string | null; whatsapp_config_id: string | null;
      purpose: string; token_epoch: number; expires_at: Date; revoked_at: Date | null; order_id: string | null; lines: number; reminded_at: Date | null;
      is_quote: boolean; created_by: string | null }[]>`
      SELECT id::text AS id, contact_id::text AS contact_id, conversation_id::text AS conversation_id,
        whatsapp_config_id::text AS whatsapp_config_id, purpose, token_epoch, expires_at, revoked_at, order_id::text AS order_id,
        jsonb_array_length(cart) AS lines, reminded_at, is_quote, created_by::text AS created_by
      FROM storefront_sessions WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid`;
    if (!session) return { kind: 'done' };
    const [settings] = await tx.$queryRaw<{ delay: number | null; checkout_enabled: boolean }[]>`
      SELECT abandoned_cart_delay_minutes AS delay, checkout_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid`;
    const skip = abandonedCartSkip({
      delayMinutes: settings?.delay ?? null, checkoutEnabled: settings?.checkout_enabled ?? false, purpose: session.purpose,
      revoked: session.revoked_at !== null, expired: session.expires_at.getTime() <= now.getTime(), orderId: session.order_id,
      cartLines: session.lines, remindedAt: session.reminded_at,
    });
    if (skip === 'already_reminded') return { kind: 'done' };
    if (skip) return { kind: 'skip', reason: skip };
    // Still a filled cart with no order after the store's delay: the feed's cart.abandoned
    // (rules, flows, webhooks), once per session whatever happens to the reminder below.
    await emitDomainEvent(tx, {
      accountId, type: 'cart.abandoned', subject: { kind: 'cart', id: session.id }, contactId: session.contact_id,
      data: { session_id: session.id, item_count: session.lines, conversation_id: session.conversation_id },
      dedupeKey: `cart:${session.id}:abandoned`,
    });

    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid
        AND idempotency_key=${`${accountId}:${abandonedCartIntentKey(sessionId)}`}`;
    if (intent?.status === 'accepted') return { kind: 'sent' };
    if (intent?.status === 'failed') return { kind: 'skip', reason: 'provider_rejected' };
    if (intent) return { kind: 'skip', reason: 'outcome_unknown' };

    const to = await cartSendContext(tx, accountId, session);
    if (to.skip !== null) return { kind: 'skip', reason: to.skip };
    const { contact, conversation, config } = to;

    // The public shop's themed checkout for a shop session of an open, published shop, else /shop/<token>.
    const url = await sessionLinkTx(tx, accountId, session, 'checkout');
    if (windowOpen(conversation, now))
      return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template: null, values: [],
        text: linkMessageText(getT('OrderNotices')('abandonedCart'), url) };
    const setting = await noticeTemplate(tx, accountId, 'abandoned_cart');
    if (!setting) return { kind: 'skip', reason: 'no_template' };
    const template = await loadTemplate(tx, accountId, setting.name, setting.language);
    const refusal = orderTemplateOutcome(template, config, NOTICE_TEMPLATE_CATEGORY.abandoned_cart);
    if (refusal || !template) return { kind: 'skip', reason: refusal?.reason ?? 'template_not_found' };
    // {{1}} customer name, {{2}} the checkout link (a variable URL button is not supported, so the link is in the body).
    return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template, text: null, values: [contact.name || '-', url] };
  });
}

/** Send a planned reminder once. An unclear outcome throws UncertainDispatchError and the key is never sent again; see refuseStopped for a stop. */
export async function dispatchCartMessage(accountId: string, key: string, p: CartSend): Promise<void> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const userId = await resolveAuditUserId(db, accountId);
  const base = { accountId, userId, conversationId: p.conversationId, contactId: p.contactId };
  if (p.text !== null) {
    const text = p.text;
    await dispatchOnce(accountId, key, refuseStopped(() => engineSendText({ ...base, text })));
  } else {
    const template = p.template!;
    const body = followupBodyValues(template, p.values);
    const headerVar = template.header_type === 'text' && extractVariableIndices(template.header_content ?? '').length > 0;
    await dispatchOnce(accountId, key, refuseStopped(() => engineSendTemplate({
      ...base, templateName: template.name, language: template.language ?? undefined, params: body, bodyValuesOnly: false,
      messageParams: { body, ...(headerVar ? { headerText: (p.values[0] ?? '-').slice(0, 60) } : {}) },
    })));
  }
}

/** Record the one reminder as sent from its accepted intent, at the time that intent was claimed (not the time of the review). */
async function recordConfirmedReminder(accountId: string, sessionId: string): Promise<string | null> {
  const changed = await worker(accountId, (tx) => tx.$executeRaw`
    UPDATE storefront_sessions s SET reminded_at=i.created_at, reminder_skip=NULL FROM outbound_intents i
    WHERE s.account_id=${accountId}::uuid AND s.id=${sessionId}::uuid AND s.reminded_at IS NULL
      AND i.account_id=s.account_id AND i.idempotency_key=${`${accountId}:${abandonedCartIntentKey(sessionId)}`} AND i.status='accepted'`);
  return changed ? 'sent' : null;
}

/**
 * One abandoned-cart job: a step of the workspace's series when it has one, else
 * the one reminder. The session records the one reminder's result: reminded_at once
 * sent, else reminder_skip with the reason (outcome_unknown for an uncertain
 * send, which staff reconcile; it is never sent again).
 */
export async function handleAbandonedCartJob(accountId: string, payload: AbandonedCartJobPayload, now = new Date()): Promise<string | null> {
  const { sessionId, step = 1 } = payload;
  if (payload.confirmed) return recordConfirmedReminder(accountId, sessionId);
  const steps = cartReminderSeriesEnabled() ? await worker(accountId, (tx) => loadCartSeriesTx(tx, accountId)) : null;
  if (steps && step <= steps.length) return handleCartStep(accountId, sessionId, step, steps, now);
  if (step > 1) {
    // The series, or this step, was turned off after the job was queued. A claimed send keeps its row: its intent decides.
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE storefront_session_reminders
      SET status='skipped', reason='disabled', settled_at=${now}
      WHERE account_id=${accountId}::uuid AND session_id=${sessionId}::uuid AND step=${step}::smallint AND status='pending'
        AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=${accountId}::uuid
          AND i.idempotency_key=${`${accountId}:${abandonedCartIntentKey(sessionId, step)}`})`);
    return null;
  }
  const record = (sent: boolean, reason: string | null) => worker(accountId, (tx) => tx.$executeRaw`
    UPDATE storefront_sessions SET reminded_at=${sent ? now : null}, reminder_skip=${reason}
    WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid AND reminded_at IS NULL`);
  const p = await planAbandonedCart(accountId, sessionId, now);
  if (p.kind === 'done') return null;
  if (p.kind === 'skip') {
    await record(false, p.reason);
    return p.reason;
  }
  if (p.kind === 'sent') {
    await record(true, null);
    return 'sent';
  }
  try {
    await dispatchCartMessage(accountId, abandonedCartIntentKey(sessionId), p);
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await record(false, 'outcome_unknown');
      return 'outcome_unknown';
    }
    if (rejectedByProvider(error)) {
      await record(false, 'provider_rejected');
      return 'provider_rejected';
    }
    const stop = await stopOutcome(accountId, abandonedCartIntentKey(sessionId), error);
    if (stop) {
      const reason = stop.status === 'skipped' ? stop.reason : stop.status;
      await record(false, reason);
      return reason;
    }
    throw error;
  }
  await record(true, null);
  return 'sent';
}

// ---------------------------------------------------------------------------
// Abandoned cart series (v1.4-a)

interface StepScope { accountId: string; sessionId: string; step: number; steps: CartSeriesStep[]; now: Date }
type StepPlan = { kind: 'done' } | { kind: 'settled'; result: string } | ({ kind: 'send' } & CartSend);

/** Keep the cart link open until `until`, never longer than the longest life a session may have. */
async function keepLinkOpenTx(tx: TenantTransaction, { accountId, sessionId }: StepScope, until: Date): Promise<void> {
  await tx.$executeRaw`UPDATE storefront_sessions
    SET expires_at=GREATEST(expires_at, LEAST(created_at + make_interval(hours => ${CART_SERIES_LIMITS.sessionMaxHours}::int), ${until}::timestamptz))
    WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid AND revoked_at IS NULL AND order_id IS NULL`;
}

/**
 * Record a step's result once, and queue the next step when it was sent (same transaction). The caller holds the session's
 * row lock. Only a waiting row changes, except that a send later known to have gone out replaces outcome_unknown.
 */
async function settleCartStepTx(tx: TenantTransaction, scope: StepScope, status: Exclude<CartStepStatus, 'pending'>, reason: string | null): Promise<string> {
  const { accountId, sessionId, step, steps, now } = scope;
  const result = status === 'sent' ? 'sent' : status === 'outcome_unknown' ? 'outcome_unknown' : reason!;
  const changed = await tx.$executeRaw`
    INSERT INTO storefront_session_reminders AS r (account_id,session_id,step,status,reason,settled_at)
    VALUES(${accountId}::uuid,${sessionId}::uuid,${step}::smallint,${status},${reason},${now})
    ON CONFLICT (account_id,session_id,step) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, settled_at=EXCLUDED.settled_at
    WHERE r.status='pending' OR (r.status='outcome_unknown' AND EXCLUDED.status='sent')`;
  if (!changed) return result;
  if (step === 1) await tx.$executeRaw`
    UPDATE storefront_sessions SET reminded_at=${status === 'sent' ? now : null}, reminder_skip=${status === 'sent' ? null : result}
    WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid AND reminded_at IS NULL`;
  const next = status === 'sent' ? steps[step] : undefined;
  if (next) {
    const dueAt = cartStepDueAt(now, next.delay_minutes!);
    await queueCartStepTx(tx, accountId, sessionId, step + 1, dueAt);
    await keepLinkOpenTx(tx, scope, new Date(dueAt.getTime() + CART_SERIES_LIMITS.keepOpenHours * 3_600_000));
  }
  return result;
}

/**
 * The step's code: the one on its row (a retry), or a new one when there is none or it ends within the hour. The message
 * states the code's own percent and the full hours it still has, never what the store set meanwhile.
 */
async function stepCouponTx(tx: TenantTransaction, { accountId, sessionId, step, now }: StepScope,
  coupon: NonNullable<CartSeriesStep['coupon']>, saved: string | null): Promise<{ code: string; hours: number; percentBps: number }> {
  const existing = saved ? await findCouponTx(tx, accountId, saved) : null;
  const hoursLeft = existing?.ends_at ? Math.floor((existing.ends_at.getTime() - now.getTime()) / 3_600_000) : 0;
  if (existing && hoursLeft >= 1) return { code: existing.code, hours: hoursLeft, percentBps: Number(existing.value) };
  const { code } = await issueAutoCouponTx(tx, accountId, { source: 'cart_reminder', percentBps: coupon.percent_bps, hours: coupon.hours, now });
  await tx.$executeRaw`UPDATE storefront_session_reminders SET coupon_code=${code}
    WHERE account_id=${accountId}::uuid AND session_id=${sessionId}::uuid AND step=${step}::smallint`;
  return { code, hours: coupon.hours, percentBps: coupon.percent_bps };
}

async function planCartStep(scope: StepScope): Promise<StepPlan> {
  const { accountId, sessionId, step, steps, now } = scope;
  return worker(accountId, async (tx): Promise<StepPlan> => {
    // The row lock makes two runs of the same step follow each other.
    const [session] = await tx.$queryRaw<{ id: string; contact_id: string; conversation_id: string | null; whatsapp_config_id: string | null;
      purpose: string; token_epoch: number; expires_at: Date; revoked_at: Date | null; order_id: string | null; lines: number; reminded_at: Date | null;
      is_quote: boolean; created_by: string | null; created_at: Date }[]>`
      SELECT id::text AS id, contact_id::text AS contact_id, conversation_id::text AS conversation_id,
        whatsapp_config_id::text AS whatsapp_config_id, purpose, token_epoch, expires_at, revoked_at, order_id::text AS order_id,
        jsonb_array_length(cart) AS lines, reminded_at, is_quote, created_by::text AS created_by, created_at
      FROM storefront_sessions WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid FOR UPDATE`;
    if (!session) return { kind: 'done' };
    const settle = async (status: Exclude<CartStepStatus, 'pending'>, reason: string | null): Promise<StepPlan> =>
      ({ kind: 'settled', result: await settleCartStepTx(tx, scope, status, reason) });

    const rows = await tx.$queryRaw<{ step: number; status: CartStepStatus; coupon_code: string | null }[]>`
      SELECT step::int AS step, status, coupon_code FROM storefront_session_reminders
      WHERE account_id=${accountId}::uuid AND session_id=${sessionId}::uuid`;
    const row = rows.find((r) => r.step === step);
    const intentKey = `${accountId}:${abandonedCartIntentKey(sessionId, step)}`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${intentKey}`;
    if (row && row.status !== 'pending') {
      // Settled: never sent again, unless an admin resolved an unclear one on the Needs review list (needs-review/review.ts).
      // Both answers queue the job again: "It was sent" accepts the intent, so the step is recorded as sent and the series goes
      // on; "Send again" retires the intent, and every check below still applies.
      if (row.status !== 'outcome_unknown') return { kind: 'done' };
      if (intent?.status === 'accepted') return settle('sent', null);
      if (intent) return { kind: 'done' };
      const cleared = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${intentKey}#reviewed:`}) LIMIT 1`;
      if (!cleared.length) return { kind: 'done' };
      await tx.$executeRaw`UPDATE storefront_session_reminders SET status='pending', reason=NULL, settled_at=NULL
        WHERE account_id=${accountId}::uuid AND session_id=${sessionId}::uuid AND step=${step}::smallint`;
    }
    if (step === 1 && session.reminded_at) return { kind: 'done' }; // the one reminder already went, before the series was on
    if (step > 1 && rows.find((r) => r.step === step - 1)?.status !== 'sent') return { kind: 'done' };

    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    if (intent?.status === 'accepted') return settle('sent', null);
    if (intent?.status === 'failed') return settle('failed', 'provider_rejected');
    if (intent) return settle('outcome_unknown', 'uncertain');

    const [settings] = await tx.$queryRaw<{ delay: number | null; checkout_enabled: boolean }[]>`
      SELECT abandoned_cart_delay_minutes AS delay, checkout_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid`;
    const skip = abandonedCartSkip({
      delayMinutes: settings?.delay ?? null, checkoutEnabled: settings?.checkout_enabled ?? false, purpose: session.purpose,
      revoked: session.revoked_at !== null, expired: session.expires_at.getTime() <= now.getTime(), orderId: session.order_id,
      cartLines: session.lines, remindedAt: null,
    });
    if (skip) return settle('skipped', skip);
    // The series runs for days: an order the customer placed another way (a new cart, the chat) ends it too.
    const [ordered] = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (SELECT 1 FROM orders
      WHERE account_id=${accountId}::uuid AND contact_id=${session.contact_id}::uuid AND created_at >= ${session.created_at}
        AND status NOT IN ('cancelled','expired')) AS found`;
    if (ordered.found) return settle('skipped', 'order_placed');
    if (step === 1) await emitDomainEvent(tx, {
      accountId, type: 'cart.abandoned', subject: { kind: 'cart', id: session.id }, contactId: session.contact_id,
      data: { session_id: session.id, item_count: session.lines, conversation_id: session.conversation_id },
      dedupeKey: `cart:${session.id}:abandoned`,
    });

    const to = await cartSendContext(tx, accountId, session);
    if (to.skip !== null) return settle('skipped', to.skip);
    const { contact, conversation, config } = to;
    const { template_name, language, coupon } = steps[step - 1];
    const open = windowOpen(conversation, now);
    const template = open ? null : await loadTemplate(tx, accountId, template_name, language);
    const variables = extractVariableIndices(template?.body_text ?? '');
    const showsCode = open || variables.includes(3);
    if (!open) {
      const refusal = orderTemplateOutcome(template, config, 'MARKETING');
      if (refusal) return settle('skipped', refusal.reason);
      // The template was edited since it was saved here: without a code to show, {{3}} and {{4}} would go out empty.
      if (variables.some((n) => n >= 3) && !(coupon && showsCode)) return settle('skipped', 'template_refused');
    }

    // Nothing can refuse the step any more: claim its row, then make its code (only when the message will show it).
    await tx.$executeRaw`INSERT INTO storefront_session_reminders(account_id,session_id,step)
      VALUES(${accountId}::uuid,${sessionId}::uuid,${step}::smallint) ON CONFLICT DO NOTHING`;
    const issued = coupon && showsCode ? await stepCouponTx(tx, scope, coupon, row?.coupon_code ?? null) : null;
    await keepLinkOpenTx(tx, scope, new Date(now.getTime() + Math.max(CART_SERIES_LIMITS.keepOpenHours, issued?.hours ?? 0) * 3_600_000));
    const url = await sessionLinkTx(tx, accountId, session, 'checkout');
    const t = getT('OrderNotices');
    const text = linkMessageText(t('abandonedCart'), url) + (issued
      ? `\n\n${t('abandonedCartCoupon', { code: issued.code, percent: String(issued.percentBps / 100), hours: String(issued.hours) })}` : '');
    // {{1}} customer name, {{2}} the checkout link, {{3}} the discount code, {{4}} the hours it is valid.
    return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template, text: open ? text : null,
      values: [contact.name || '-', url, issued?.code ?? '-', issued ? String(issued.hours) : '-'] };
  });
}

/** One step: 'sent', 'outcome_unknown', the reason it was not sent (the series ends there), or null when there was nothing to do. */
async function handleCartStep(accountId: string, sessionId: string, step: number, steps: CartSeriesStep[], now: Date): Promise<string | null> {
  const scope: StepScope = { accountId, sessionId, step, steps, now };
  const settle = (status: Exclude<CartStepStatus, 'pending'>, reason: string | null) => worker(accountId, async (tx) => {
    await tx.$queryRaw`SELECT id FROM storefront_sessions WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid FOR UPDATE`;
    return settleCartStepTx(tx, scope, status, reason);
  });
  const p = await planCartStep(scope);
  if (p.kind === 'done') return null;
  if (p.kind === 'settled') return p.result;
  try {
    await dispatchCartMessage(accountId, abandonedCartIntentKey(sessionId, step), p);
  } catch (error) {
    if (error instanceof UncertainDispatchError) return settle('outcome_unknown', 'uncertain');
    if (rejectedByProvider(error)) return settle('failed', 'provider_rejected');
    const stop = await stopOutcome(accountId, abandonedCartIntentKey(sessionId, step), error);
    if (stop) return settle(stop.status, stop.reason);
    throw error; // nothing was settled: the job's retry decides from the row and the intent
  }
  return settle('sent', null);
}

// ---------------------------------------------------------------------------
// COD confirmation

export interface CodConfirmJobPayload { orderId: string }

export const codConfirmReplyIntentKey = (orderId: string) => `order:${orderId}:cod_confirm_reply`;

export type CodSend =
  | { kind: 'buttons'; contactId: string; conversationId: string; ref: string }
  | { kind: 'template'; contactId: string; /** Null: no chat yet, opened on configId just before the send. */ conversationId: string | null;
      contactPhone: string | null; configId: string; template: TemplateRow; values: string[]; buttons: { yes: number; no: number } | null };
export type CodSendPlan = CodSend | { kind: 'settle'; outcome: Outcome; uncertain?: boolean };
type CodPlan = CodSendPlan | { kind: 'done' };

/** The order columns a COD message is planned from. */
export interface CodOrderRow { id: string; external_id: string | null; status: string; payment_method: string;
  cod_confirmation: string | null; contact_id: string | null; conversation_id: string | null; whatsapp_config_id: string | null;
  created_at: Date; source: string; external_number: string | null; external_store_id: string | null; external_status: string | null }

/** How the buyer knows the order: a store's order by its own number, never by our key (it holds the store id). */
export function codReference(order: { id: string; source: string; external_id: string | null; external_number: string | null }): string {
  const number = isExternalOrderSource(order.source) ? storeOrderNumber(order) : null;
  return number ? `#${number}` : orderReference(order);
}

async function settleCod(accountId: string, orderId: string, outcome: Outcome) {
  await worker(accountId, async (tx) => {
    await tx.$executeRaw`INSERT INTO order_messages(account_id,order_id,kind,status,reason)
      VALUES(${accountId}::uuid,${orderId}::uuid,'cod_confirm',${outcome.status},${outcome.reason})
      ON CONFLICT(account_id,order_id,kind) DO UPDATE SET status=EXCLUDED.status,reason=EXCLUDED.reason,updated_at=now()
      WHERE order_messages.resolved_at IS NULL`;
    if (outcome.status === 'sent') await queueCodReminderTx(tx, accountId, orderId, new Date());
  });
}

async function planCodConfirm(accountId: string, orderId: string, now: Date): Promise<CodPlan> {
  return worker(accountId, async (tx): Promise<CodPlan> => {
    const [order] = await tx.$queryRaw<CodOrderRow[]>`
      SELECT id::text AS id, source, external_id, external_number, external_store_id, external_status, status, payment_method, cod_confirmation, contact_id::text AS contact_id,
        conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id, created_at
      FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
    const woo = order?.source === 'woocommerce';
    // A connected store's order (except a WooCommerce one while its switch is on), or one answered, cancelled or not COD any more: nothing to ask.
    if (!order || (isExternalOrderSource(order.source) && !(woo && wooCodConfirmEnabled())) || order.payment_method !== 'cod' || order.cod_confirmation !== 'pending' || !(['new', 'confirmed'].includes(order.status) || isWooOnHold(order)))
      return { kind: 'done' };
    const [existing] = await tx.$queryRaw<{ status: string; resolved_at: Date | null }[]>`
      SELECT status, resolved_at FROM order_messages WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind='cod_confirm'`;
    if (existing?.resolved_at || existing?.status === 'sent') return { kind: 'done' };
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${codConfirmIntentKey(orderId)}`}`;
    if (intent?.status === 'accepted') return { kind: 'settle', outcome: { status: 'sent', reason: null } };
    if (intent?.status === 'failed') return { kind: 'settle', outcome: { status: 'failed', reason: 'provider_rejected' } };
    if (intent) return { kind: 'settle', outcome: { status: 'outcome_unknown', reason: 'uncertain' }, uncertain: true };

    return codSendPlanTx(tx, accountId, order, now);
  });
}

/** How a COD message for this order goes out now: buttons inside the window, else the template; or why it may not (`settle`). */
export async function codSendPlanTx(tx: TenantTransaction, accountId: string, order: CodOrderRow, now: Date): Promise<CodSendPlan> {
  const woo = order.source === 'woocommerce';
  const skip = (reason: string): CodSendPlan => ({ kind: 'settle', outcome: { status: 'skipped', reason } });
  const block = (reason: string): CodSendPlan => ({ kind: 'settle', outcome: { status: 'blocked', reason } });
  const fail = (reason: string): CodSendPlan => ({ kind: 'settle', outcome: { status: 'failed', reason } });
  if (woo) {
    const [store] = await tx.$queryRaw<{ asks: boolean; on_hold: boolean }[]>`SELECT cod_confirm_enabled AS asks, cod_confirm_on_hold AS on_hold FROM woocommerce_stores
      WHERE account_id=${accountId}::uuid AND id::text=${order.external_store_id}`;
    if (!store) return skip('store_disconnected');
    if (!store.asks || (isWooOnHold(order) && !store.on_hold)) return skip('disabled');
  }
  if (!order.contact_id) return skip('contact_missing');
  const [contact] = await tx.$queryRaw<ContactRow[]>`
    SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at FROM contacts
    WHERE account_id=${accountId}::uuid AND id=${order.contact_id}::uuid`;
  if (!contact) return skip('contact_missing');
  const consent = consentRefusal(contact, order.created_at);
  if (consent) return skip(consent);
  if (await isSuspended(tx, accountId)) return block('workspace_suspended');
  if (!resolveContactSendTarget(contact)) return fail('no_address');
  const conversation = await pickConversation(tx, accountId, contact.id, order.conversation_id, true);
  if (!conversation && !woo) return fail('no_conversation');
  // A store's buyer normally has no chat yet: the template opens one, which needs a phone number.
  if (!conversation && !contact.phone) return fail('no_address');
  // The button message is a bot message: an agent's takeover holds it back (staff see the order as pending).
  if (conversation?.bot_paused) return block('bot_paused');
  let config;
  try {
    if (conversation) assertWhatsAppConversation(conversation);
    config = await getNumberConfig(tx, accountId, conversation?.whatsapp_config_id ?? order.whatsapp_config_id);
  } catch (error) {
    if (error instanceof NoNumberError) return fail('number_unavailable');
    throw error;
  }
  if (isNumberDisconnected(config)) return fail('number_unavailable');
  const ref = codReference(order);
  if (conversation && windowOpen(conversation, now)) return { kind: 'buttons', contactId: contact.id, conversationId: conversation.id, ref };
  // A shop order's template only asks, and the answer reaches staff in the chat: its buttons may be in any order. A
  // WooCommerce order's must have exactly two quick replies (the first confirms, the second cancels), which carry the answer.
  const setting = await noticeTemplate(tx, accountId, 'cod_confirm');
  if (!setting) return block('no_template');
  const template = await loadTemplate(tx, accountId, setting.name, setting.language);
  const refusal = orderTemplateOutcome(template, config, NOTICE_TEMPLATE_CATEGORY.cod_confirm);
  if (refusal || !template) return { kind: 'settle', outcome: refusal ?? { status: 'blocked', reason: 'template_not_found' } };
  const buttons = woo ? codTemplateButtons(template.buttons) : null;
  if (woo && !buttons) return block('template_buttons_missing');
  return { kind: 'template', contactId: contact.id, conversationId: conversation?.id ?? null, contactPhone: contact.phone,
    configId: config.id, template, values: [contact.name || '-', ref], buttons };
}

/** The message of a COD confirmation: a short question and the two buttons. */
export function codConfirmPayload(orderId: string, ref: string) {
  const t = getT('OrderNotices');
  return {
    kind: 'buttons' as const,
    body: t('codConfirmBody', { ref }),
    buttons: [
      { id: codConfirmButtonId(orderId, 'yes'), title: t('codConfirmYes') },
      { id: codConfirmButtonId(orderId, 'no'), title: t('codConfirmNo') },
    ],
  };
}

/**
 * Sends a planned COD message once under `key` (opening the buyer's chat first when there is none). Returns the refusal decided
 * before the intent (nothing was sent), or null when it went out; throws what dispatchOnce throws. `payload` replaces the buttons
 * message; `beforeSend` runs inside the intent, directly before the provider call, and may still refuse with NotDispatchedError.
 */
export async function sendCodPlan(accountId: string, orderId: string, key: string, p: CodSend,
  opts: { payload?: ReturnType<typeof codConfirmPayload>; beforeSend?: () => Promise<void>;
    /** Claims the key again after an attempt that provably sent nothing. */ retryRejected?: boolean } = {}): Promise<Outcome | null> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const userId = await resolveAuditUserId(db, accountId);
  let conversationId = p.conversationId;
  if (!conversationId && p.kind === 'template') {
    // Decided before the intent: a refusal here sent nothing.
    const refuse = (reason: string): Outcome => ({ status: 'failed', reason });
    const digits = normalizePhone(p.contactPhone ?? '');
    if (!digits) return refuse('no_address');
    let opened;
    try {
      opened = await resolveConversationByPhone(db, accountId, `+${digits}`, null, { whatsappConfigId: p.configId });
    } catch (error) {
      if (error instanceof SendMessageError && error.status === 400) return refuse('number_unavailable');
      throw error; // a database error: the job tries again
    }
    // The phone belongs to another contact now: their tap would not count for this order.
    if (opened.contactId !== p.contactId) return refuse('no_conversation');
    conversationId = opened.conversationId;
  }
  const base = { accountId, userId, conversationId: conversationId!, contactId: p.contactId };
  if (p.kind === 'buttons') {
    await dispatchOnce(accountId, key, async () => {
      await opts.beforeSend?.();
      return engineSendInteractive({ ...base, orderNotice: true, payload: opts.payload ?? codConfirmPayload(orderId, p.ref) });
    }, { retryRejected: opts.retryRejected });
  } else {
    const template = p.template;
    const body = followupBodyValues(template, p.values);
    const buttonParams = p.buttons && { [p.buttons.yes]: codConfirmButtonId(orderId, 'yes'), [p.buttons.no]: codConfirmButtonId(orderId, 'no') };
    await dispatchOnce(accountId, key, async () => {
      await opts.beforeSend?.();
      return engineSendTemplate({
        ...base, serviceMessage: true, templateName: template.name, language: template.language ?? undefined, params: body,
        bodyValuesOnly: false, messageParams: { body, ...(buttonParams ? { buttonParams } : {}) },
      });
    }, { retryRejected: opts.retryRejected });
  }
  return null;
}

/** Run one COD confirmation job. An uncertain send is recorded in the order_messages ledger and never repeated. */
export async function handleCodConfirmJob(
  accountId: string, payload: CodConfirmJobPayload, meta: { attempts: number; maxAttempts: number }, now = new Date(),
): Promise<Outcome | null> {
  const { orderId } = payload;
  const uncertain = async () => {
    await settleCod(accountId, orderId, { status: 'outcome_unknown', reason: 'uncertain' });
    if (meta.attempts < meta.maxAttempts) throw new UncertainDispatchError();
  };
  const p = await planCodConfirm(accountId, orderId, now);
  if (p.kind === 'done') return null;
  if (p.kind === 'settle') {
    if (p.uncertain) {
      await uncertain();
      return p.outcome;
    }
    await settleCod(accountId, orderId, p.outcome);
    return p.outcome;
  }
  try {
    const refused = await sendCodPlan(accountId, orderId, codConfirmIntentKey(orderId), p);
    if (refused) {
      await settleCod(accountId, orderId, refused);
      return refused;
    }
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await uncertain();
      return { status: 'outcome_unknown', reason: 'uncertain' };
    }
    if (rejectedByProvider(error)) {
      const outcome: Outcome = isConsentSuppressed(error) ? { status: 'skipped', reason: 'opted_out' } : { status: 'failed', reason: 'provider_rejected' };
      await settleCod(accountId, orderId, outcome);
      return outcome;
    }
    throw error;
  }
  const outcome: Outcome = { status: 'sent', reason: null };
  await settleCod(accountId, orderId, outcome);
  return outcome;
}

// ---------------------------------------------------------------------------
// The customer's answer

export interface CodConfirmReplyInput {
  accountId: string;
  /** The sender, as resolved by the inbound pipeline. */
  contactId: string;
  conversationId: string;
  replyId: string | null | undefined;
}

export interface CodConfirmReplyResult {
  /** True when the tap was a valid answer from the order's own contact: bots and the away message then stay silent. */
  handled: boolean;
  outcome: 'confirmed' | 'declined' | 'ignored' | /** v3.1-f: after the automatic cancel; recorded for staff. */ 'late';
}

type Claim = { kind: 'not_ours' } | { kind: 'late'; choice: 'yes' | 'no'; ref: string } | { kind: 'applied'; state: 'confirmed' | 'declined'; ref: string };

/**
 * An inbound tap on a COD confirmation button (called from processInboundActions;
 * only the reply send runs inside its stage checkpoint). The tap counts only
 * when the sender is the order's own contact in this workspace and the order is
 * still open. Pending becomes confirmed (yes) or declined (no) once, with an
 * order event; a declined order is NOT cancelled (staff decide). A replay
 * finds the answer already stored and only re-runs the one reply, which
 * dispatchOnce sends once. A later tap that contradicts the stored answer is ignored.
 * A new answer on a WooCommerce order is queued for its store in the same transaction.
 * v3.1-f: once the order was cancelled automatically (or its store was asked to and did not refuse), a tap is a late answer: one
 * order event per choice for staff and one reply; neither the stored answer nor the order changes. When the store did not cancel,
 * the order is still alive and the tap counts as always.
 */
export async function handleCodConfirmReply(
  input: CodConfirmReplyInput,
  /** Wraps the one send (the inbound job passes its stage checkpoint); the claim before it is replay-safe on its own. */
  runSend: (send: () => Promise<unknown>) => Promise<unknown> = (send) => send(),
): Promise<CodConfirmReplyResult> {
  const parsed = parseCodConfirmReply(input.replyId);
  if (!parsed) return { handled: false, outcome: 'ignored' };
  const { accountId } = input;
  const claim = await worker(accountId, async (tx): Promise<Claim> => {
    const [order] = await tx.$queryRaw<{ id: string; external_id: string | null; status: string; payment_method: string;
      contact_id: string | null; cod_confirmation: string | null; source: string; external_number: string | null; external_status: string | null }[]>`
      SELECT id::text AS id, source, external_id, external_number, external_status, status, payment_method, contact_id::text AS contact_id, cod_confirmation
      FROM orders WHERE account_id=${accountId}::uuid AND id=${parsed.orderId}::uuid FOR UPDATE`;
    if (codFollowupEnabled() && order && order.contact_id === input.contactId && order.payment_method === 'cod') {
      const [cancelled] = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM order_events WHERE account_id=${accountId}::uuid
        AND order_id=${order.id}::uuid AND (kind='cod_auto_cancelled' OR (kind='cod_auto_cancel_requested'
          AND (${order.status === 'cancelled'} OR NOT EXISTS (SELECT 1 FROM order_events s WHERE s.account_id=${accountId}::uuid AND s.order_id=${order.id}::uuid
            AND (s.kind='store_cancel_failed' OR (s.kind='store_cancel_saved' AND s.detail='status_kept')))))) LIMIT 1`;
      if (cancelled) {
        await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor)
          SELECT ${accountId}::uuid,${order.id}::uuid,'cod_late_answer',${parsed.choice},'customer'
          WHERE NOT EXISTS (SELECT 1 FROM order_events WHERE account_id=${accountId}::uuid AND order_id=${order.id}::uuid AND kind='cod_late_answer'
            AND detail=${parsed.choice})`;
        return { kind: 'late', choice: parsed.choice, ref: codReference(order) };
      }
    }
    if (!order || order.contact_id !== input.contactId || order.payment_method !== 'cod' || !isCodConfirmation(order.cod_confirmation)
      || !(['new', 'confirmed'].includes(order.status) || isWooOnHold(order))) return { kind: 'not_ours' };
    const next = codTransition(order.cod_confirmation, parsed.choice);
    if (next) {
      await tx.$executeRaw`UPDATE orders SET cod_confirmation=${next} WHERE account_id=${accountId}::uuid AND id=${order.id}::uuid`;
      await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,actor)
        VALUES(${accountId}::uuid,${order.id}::uuid,${next === 'confirmed' ? 'cod_customer_confirmed' : 'cod_customer_declined'},'customer')`;
      if (order.source === 'woocommerce' && wooCodConfirmEnabled()) await queueStoreCodAnswerTx(tx, accountId, order.id);
      // ie-f: a confirmed shop order may now be offered a discount to pay online.
      if (next === 'confirmed' && !isExternalOrderSource(order.source)) await queueCodPrepaidOfferTx(tx, accountId, order.id);
      if (await codFollowupActiveTx(tx, accountId)) await setCodTagTx(tx, accountId, order.id, next === 'confirmed' ? 'cod_confirmed' : 'cod_cancelled');
      return { kind: 'applied', state: next, ref: codReference(order) };
    }
    // Already answered: the same answer again is a replay (re-run the reply stage); the opposite one changes nothing.
    const same = order.cod_confirmation === (parsed.choice === 'yes' ? 'confirmed' : 'declined');
    return same ? { kind: 'applied', state: order.cod_confirmation as 'confirmed' | 'declined', ref: codReference(order) } : { kind: 'not_ours' };
  });
  if (claim.kind === 'not_ours') return { handled: false, outcome: 'ignored' };

  const t = getT('OrderNotices');
  const late = claim.kind === 'late';
  const yes = late ? claim.choice === 'yes' : claim.state === 'confirmed';
  const text = t(yes ? (late ? 'codLateAnswer' : 'codConfirmThanksYes') : 'codConfirmThanksNo', { ref: claim.ref });
  const replyKey = (late ? codLateReplyIntentKey : codConfirmReplyIntentKey)(parsed.orderId);
  await runSend(async () => {
    try {
      const db = createAdminClient({ accountId, role: 'owner' });
      const userId = await resolveAuditUserId(db, accountId);
      await dispatchOnce(accountId, replyKey, () => engineSendText({
        accountId, userId, conversationId: input.conversationId, contactId: input.contactId, text, serviceMessage: true,
      }));
    } catch (error) {
      // A provider rejection sent nothing and is not retried; an uncertain send propagates to the stage checkpoint.
      if (!rejectedByProvider(error)) throw error;
      console.warn('[cod-confirm] reply not sent', 'provider_rejected');
    }
  });
  return { handled: true, outcome: late ? 'late' : claim.state };
}
