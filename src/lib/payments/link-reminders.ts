/**
 * ie-f: payments.link_reminder. One or two WhatsApp reminders for a payment link that was sent in a chat and is still unpaid.
 * Behind PAYMENT_REMINDERS_ENABLED and the workspace's own setting (payment_nudge_settings), both off by default.
 *
 * The payment sweep (reconcile-sweep.ts, every 10 minutes) finds the links that are due and writes one payment_link_reminders row per
 * link and slot, with its job, in one transaction. Only links made after the reminders were turned on, whose address was really
 * written in the chat; never the link of a pay-now offer (cod-prepaid-offer.ts), which is marketing and ends by itself.
 *
 * The job checks everything again, and reads the link once more directly before the provider call, so a link paid, cancelled or expired
 * in the meantime gets nothing. One send through dispatchOnce per row: an unclear one is recorded for staff and never repeated.
 * It is a message about a payment the customer was asked for: an agent's takeover does not hold it, a block or an opt-out does, and it
 * waits for quiet hours (ie-a) but does not count against the weekly marketing limit. Logs carry ids and codes only.
 *
 * Backlog 352: with INSTAGRAM_PAYMENT_REMINDERS_ENABLED and the workspace's "Also on Instagram", links made after that and sent in an
 * Instagram chat are reminded about too, with the same row, job and key per slot. The reminder is the "Pay now" card, and it follows
 * the rules of every automated Instagram message, a little stricter: only within 23 hours of the customer's last message, an hour before
 * Instagram's own limit (also after a click-to-Direct ad; never the human agent tag, no template instead), and never while automated replies are paused in the chat. A
 * paused chat waits: the sweep leaves it out and a queued reminder looks again later, so it still goes when they are resumed in time.
 * The link and its payment attempts are also read again at the provider, and only one that is clearly unpaid with no attempt under way
 * is reminded about.
 */
import { Prisma } from '@prisma/client';
import { createAdminClient } from '@/lib/data/admin';
import type { TenantTransaction } from '@/lib/db/tenant';
import { engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { isSuspended, WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { pickConversation, rejectedByProvider, windowOpen, type ContactRow } from '@/lib/commerce/cart-followup-jobs';
import { minorFromDb } from '@/lib/commerce/money';
import { consentRefusal, followupBodyValues, loadTemplate, orderReference, orderTemplateOutcome, worker, type TemplateRow } from '@/lib/commerce/order-followup';
import { channelConsent } from '@/lib/contacts/channel-consent';
import { instagramFlowSend } from '@/lib/flows/channel-send';
import { formatMoney } from '@/lib/format/money';
import { getT } from '@/lib/i18n/translate';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { notSpamSql } from '@/lib/inbox/spam/config';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { guardWakeAt, loadActiveSendGuard, quietHoldUntil, type ActiveSendGuard } from '@/lib/send-guard/guard';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { BotRepliesPausedError, isConsentSuppressed, suppressedReason } from '@/lib/whatsapp/bot-pause-error';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { linkProvider } from './link-provider';
import { enqueueLinkReminderTx, linkReminderIntentKey } from './link-reminder-queue';
import { paymentLinkErrorFromInstagram, PaymentLinkError, providerError, reconcilePaymentLink, secretsOrThrow, selectLink } from './links';
import { paymentRemindersEnabled } from './nudge-flags';
import { workerPaymentNudgesTx } from './nudge-settings';
import { fetchOrderPaymentStatuses } from './razorpay';

/** Links found per workspace, slot and sweep; the rest follow in the next one. */
const BATCH = 100;
/**
 * Instagram reminders one workspace may have waiting for a worker at a time: each one asks the payment provider first (up to 15
 * seconds a request when it is down), in the lane every workspace's timers share.
 */
const INSTAGRAM_BATCH = 10;
/** How long a queued reminder waits before it looks again at a chat whose automated replies are paused. */
const PAUSED_RETRY_MS = 30 * 60_000;
/** A link older than this is left alone, also right after a long outage. */
const MAX_LINK_AGE_DAYS = 30;
/** A link must still be payable for this long when its reminder goes out. */
const MIN_LEFT_MS = 5 * 60_000;

/** Find this workspace's links that are due a reminder and queue one job each. Returns how many were queued. */
export async function schedulePaymentReminders(accountId: string, now = new Date()): Promise<number> {
  if (!paymentRemindersEnabled()) return 0;
  return worker(accountId, async (tx) => {
    const settings = (await workerPaymentNudgesTx(tx, accountId))?.reminders;
    if (!settings?.enabled || !settings.enabledAt) return 0;
    type Due = { id: string; payment_link_id: string; slot: number };
    const oldest = new Date(now.getTime() - MAX_LINK_AGE_DAYS * 86_400_000);
    const stillOpen = new Date(now.getTime() + 2 * MIN_LEFT_MS);
    const findFirst = (chat: Prisma.Sql, limit: number) => tx.$queryRaw<Due[]>`
      INSERT INTO payment_link_reminders(account_id,payment_link_id,slot,due_at)
      SELECT l.account_id, l.id, 1, ${now} FROM payment_links l
      JOIN conversations c ON c.account_id=l.account_id AND c.id=l.conversation_id
      WHERE l.account_id=${accountId}::uuid AND l.status='created' AND l.short_url IS NOT NULL AND l.contact_id IS NOT NULL
        AND ${chat} AND l.created_at > ${settings.enabledAt} AND l.created_at > ${oldest}
        AND l.created_at <= ${new Date(now.getTime() - settings.gap1Minutes * 60_000)}
        AND (l.expires_at IS NULL OR l.expires_at > ${stillOpen})
        AND NOT EXISTS (SELECT 1 FROM payment_link_reminders r WHERE r.account_id=l.account_id AND r.payment_link_id=l.id AND r.slot=1)
        AND NOT EXISTS (SELECT 1 FROM cod_prepaid_offers o WHERE o.account_id=l.account_id AND o.reference_id=l.reference_id)
        AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=l.account_id AND m.conversation_id=l.conversation_id
          AND m.sender_type<>'customer' AND m.created_at >= l.created_at AND (position(l.short_url in m.content_text) > 0
            -- The "Pay now" card keeps the address on its button (payment-card.ts).
            OR (c.channel='instagram' AND m.interactive_payload @> jsonb_build_object('ig', jsonb_build_object('payment_link', true),
              'buttons', jsonb_build_array(jsonb_build_object('url', l.short_url))))))
      ORDER BY l.created_at LIMIT ${limit}
      ON CONFLICT (account_id,payment_link_id,slot) DO NOTHING
      RETURNING id::text AS id, payment_link_id::text AS payment_link_id, slot::int AS slot`;
    const findSecond = async (chat: Prisma.Sql, limit: number) => settings.gap2Minutes === null ? [] : tx.$queryRaw<Due[]>`
      INSERT INTO payment_link_reminders(account_id,payment_link_id,slot,due_at)
      SELECT l.account_id, l.id, 2, ${now} FROM payment_link_reminders f
      JOIN payment_links l ON l.account_id=f.account_id AND l.id=f.payment_link_id
      LEFT JOIN conversations c ON c.account_id=l.account_id AND c.id=l.conversation_id
      WHERE f.account_id=${accountId}::uuid AND f.slot=1 AND f.status='sent' AND f.sent_at <= ${new Date(now.getTime() - settings.gap2Minutes * 60_000)}
        AND l.status='created' AND l.created_at > ${settings.enabledAt} AND l.created_at > ${oldest}
        AND (l.expires_at IS NULL OR l.expires_at > ${stillOpen})
        AND ${chat}
        AND NOT EXISTS (SELECT 1 FROM payment_link_reminders r WHERE r.account_id=l.account_id AND r.payment_link_id=l.id AND r.slot=2)
      ORDER BY f.sent_at LIMIT ${limit}
      ON CONFLICT (account_id,payment_link_id,slot) DO NOTHING
      RETURNING id::text AS id, payment_link_id::text AS payment_link_id, slot::int AS slot`;
    const due = [...await findFirst(Prisma.sql`c.channel='whatsapp'`, BATCH), ...await findSecond(Prisma.sql`c.channel IS DISTINCT FROM 'instagram'`, BATCH)];
    if (settings.instagramSince) {
      // Not while automated replies are paused: no row is written, so a later sweep still finds the link.
      const notPaused = Prisma.sql`NOT (c.bot_paused AND (c.bot_paused_until IS NULL OR c.bot_paused_until > ${now})) ${notSpamSql('c')}`;
      const chat = Prisma.sql`(c.channel='instagram' AND l.created_at > ${settings.instagramSince} AND ${notPaused})`;
      // Waiting now or for quiet hours to end, but not in a paused chat: that can last days and must not hold back other customers.
      // An hour bounds what a job that ended without an answer can hold back.
      const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM payment_link_reminders r
        JOIN payment_links l ON l.account_id=r.account_id AND l.id=r.payment_link_id
        JOIN conversations c ON c.account_id=l.account_id AND c.id=l.conversation_id AND c.channel='instagram'
        WHERE r.account_id=${accountId}::uuid AND r.status='queued' AND r.due_at > ${new Date(now.getTime() - 3_600_000)} AND ${notPaused}`;
      const room = INSTAGRAM_BATCH - waiting;
      const first = room > 0 ? await findFirst(chat, room) : [];
      due.push(...first, ...(room > first.length ? await findSecond(chat, room - first.length) : []));
    }
    for (const row of due) await enqueueLinkReminderTx(tx, accountId, row.id, `payrem:${row.payment_link_id}:${row.slot}`, now);
    return due.length;
  });
}

type ReminderStatus = 'sent' | 'skipped' | 'blocked' | 'failed' | 'outcome_unknown';
interface LinkRow {
  id: string; status: string; short_url: string | null; amount_minor: bigint; currency: string; description: string | null; expires_at: Date | null; created_at: Date;
  contact_id: string | null; conversation_id: string | null; channel: string | null; order_id: string | null; order_external_id: string | null;
  /** The order or appointment it pays was paid another way, is off, or is a cart finished in the Shopify store (340). A paid order that still owes money (after an edit) stays open. */
  subject_closed: boolean;
}
type Plan =
  | { kind: 'done'; code: string }
  | { kind: 'uncertain' }
  | { kind: 'send'; link: LinkRow; slot: number; contactId: string; conversationId: string; name: string; template: TemplateRow | null; instagram: boolean };

export async function readLinkTx(tx: TenantTransaction, accountId: string, linkId: string): Promise<LinkRow | null> {
  const [row] = await tx.$queryRaw<LinkRow[]>`
    SELECT l.id::text AS id, l.status, l.short_url, l.amount_minor, l.currency, l.description, l.expires_at, l.created_at, l.contact_id::text AS contact_id,
      l.conversation_id::text AS conversation_id, c.channel, l.order_id::text AS order_id, o.external_id AS order_external_id,
      COALESCE(o.status='cancelled' OR (o.finished_at IS NOT NULL AND o.paid_at IS NULL) OR (o.paid_at IS NOT NULL AND (o.amount_paid_minor=0 OR COALESCE(o.total_minor,o.subtotal_minor) - o.amount_paid_minor
        - COALESCE((SELECT p.discount_minor FROM cod_prepaid_offers p WHERE p.account_id=o.account_id AND p.order_id=o.id AND p.settled_at IS NOT NULL),0) <= 0)), false) OR COALESCE(a.payment_status='paid' OR a.status='cancelled', false) AS subject_closed
    FROM payment_links l
    LEFT JOIN conversations c ON c.account_id=l.account_id AND c.id=l.conversation_id
    LEFT JOIN orders o ON o.account_id=l.account_id AND o.id=l.order_id
    LEFT JOIN appointments a ON a.account_id=l.account_id AND a.id=l.appointment_id
    WHERE l.account_id=${accountId}::uuid AND l.id=${linkId}::uuid`;
  return row ?? null;
}

/** Why the link needs no reminder (or payment.failed event, payment-failed.ts) any more, or null. */
export function linkClosed(link: LinkRow | null, now: Date): string | null {
  if (!link || link.status !== 'created' || !link.short_url) return 'link_closed';
  if (link.expires_at && link.expires_at.getTime() <= now.getTime() + MIN_LEFT_MS) return 'link_expired';
  return link.subject_closed ? 'order_closed' : null;
}

/**
 * Why an automated message may not go to the link's Instagram chat now, or null. The chat is looked up again: one that is deleted, or about to be, gets nothing.
 * 23 hours only (windowOpen), whatever INSTAGRAM_CTD_WINDOW_ENABLED allows other messages. A pause is not a refusal: it holds the reminder (holdPaused).
 */
async function instagramRefusalTx(tx: TenantTransaction, accountId: string, link: LinkRow | null, now: Date): Promise<string | null> {
  if (!link?.contact_id || !link.conversation_id) return 'channel';
  const conversation = await pickConversation(tx, accountId, link.contact_id, link.conversation_id);
  if (!conversation || conversation.id !== link.conversation_id || conversation.channel !== 'instagram') return 'channel';
  if (await chatBeingDeleted(tx, accountId, conversation.id)) return 'channel';
  const [contact] = await tx.$queryRaw<{ blocked_at: Date | null; opted_out_at: Date | null; instagram_opted_out_at: Date | null }[]>`
    SELECT blocked_at, opted_out_at, instagram_opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${link.contact_id}::uuid`;
  if (!contact) return 'channel';
  const consent = consentRefusal(contact, new Date(0)) ?? (channelConsent(contact, 'instagram') === 'opted_out' ? 'opted_out' : null);
  if (consent) return consent;
  return windowOpen(conversation, now) ? null : 'window_closed';
}

/**
 * What the provider says about the link right now: null = clearly unpaid, with no attempt that could still succeed (as payment-failed.ts).
 * Anything else is applied to our row and gets no reminder. Throws PaymentLinkError when it could not be asked.
 *
 * PayU lists every attempt on the link. Razorpay lists only captured payments there, so the others are read from the link's order.
 * NOT CONFIRMED YET: that Razorpay shows the order as soon as the customer has tried to pay. Its docs do not say it; their samples have
 * no order_id on a new link and one on an unpaid link that was used. So a link without an order counts as never tried and is reminded
 * about: waiting for an order would leave out every customer who never opened the link.
 */
async function paymentUnderWay(accountId: string, linkId: string): Promise<string | null> {
  const row = await worker(accountId, (tx) => selectLink(tx, accountId, { id: linkId }));
  if (!row) return 'link_closed';
  const secrets = await secretsOrThrow(accountId, row.provider);
  const refused = (error: unknown): never => { throw providerError(error); };
  // The link first, then the order's attempts: one that succeeds in between is seen in the second read.
  const seen = await linkProvider(secrets.provider).fetch(secrets, row).catch(refused);
  const attempts = seen.payments.map((payment) => payment.status);
  if (secrets.provider === 'razorpay' && seen.orderId)
    attempts.push(...await fetchOrderPaymentStatuses({ keyId: secrets.keyId, keySecret: secrets.keySecret, id: seen.orderId }).catch(refused));
  if (seen.status === 'created' && !seen.unreadablePayments && attempts.every((status) => status === 'failed')) return null;
  const { link } = await reconcilePaymentLink(accountId, linkId);
  return link.status === 'created' ? 'payment_pending' : 'link_closed';
}
/** Asking again cannot help: the provider is disconnected, its keys are wrong (refused twice), or it refused the request. */
const FINAL_PROVIDER_CODES: readonly string[] = ['not_connected', 'provider_auth', 'provider_rejected'];

async function settleTx(tx: TenantTransaction, accountId: string, reminderId: string, status: ReminderStatus, reason: string | null, now: Date): Promise<void> {
  await tx.$executeRaw`UPDATE payment_link_reminders SET status=${status}, reason=${reason},
      sent_at=CASE WHEN ${status}='sent' THEN ${now}::timestamptz ELSE sent_at END
    WHERE account_id=${accountId}::uuid AND id=${reminderId}::uuid AND (status='queued' OR (status='outcome_unknown' AND ${status}='sent'))`;
}

async function planReminder(accountId: string, reminderId: string, guard: ActiveSendGuard | null, jobId: string, now: Date): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    const [row] = await tx.$queryRaw<{ payment_link_id: string; slot: number; status: string }[]>`
      SELECT payment_link_id::text AS payment_link_id, slot::int AS slot, status FROM payment_link_reminders
      WHERE account_id=${accountId}::uuid AND id=${reminderId}::uuid FOR UPDATE`;
    if (!row) return { kind: 'done', code: 'missing' };
    const settle = async (status: ReminderStatus, reason: string | null): Promise<Plan> => {
      await settleTx(tx, accountId, reminderId, status, reason, now);
      return { kind: 'done', code: reason ?? status };
    };
    const key = `${accountId}:${linkReminderIntentKey(row.payment_link_id, row.slot)}`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${key}`;
    if (row.status !== 'queued') {
      // Settled. Only an unclear send can change, after an admin answered it under Needs review (see cod-prepaid-offer.ts).
      if (row.status !== 'outcome_unknown') return { kind: 'done', code: 'already_settled' };
      if (!intent) {
        const cleared = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
          WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${key}#reviewed:`}) LIMIT 1`;
        if (!cleared[0]) return { kind: 'done', code: 'already_settled' };
        await tx.$executeRaw`UPDATE payment_link_reminders SET status='queued', reason=NULL WHERE account_id=${accountId}::uuid AND id=${reminderId}::uuid`;
      } else if (intent.status !== 'accepted') return { kind: 'done', code: 'already_settled' };
    }
    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    if (intent?.status === 'accepted') return settle('sent', null);
    if (intent?.status === 'failed') return settle('failed', 'provider_rejected');
    if (intent) {
      await settle('outcome_unknown', 'uncertain');
      return { kind: 'uncertain' };
    }

    const settings = paymentRemindersEnabled() ? (await workerPaymentNudgesTx(tx, accountId))?.reminders : null;
    if (!settings?.enabled) return settle('skipped', 'disabled');
    const link = await readLinkTx(tx, accountId, row.payment_link_id);
    const closed = linkClosed(link, now);
    if (closed || !link) return settle('skipped', closed ?? 'link_closed');
    if (!link.contact_id || !link.conversation_id) return settle('skipped', 'channel');
    const [contact] = await tx.$queryRaw<ContactRow[]>`SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${link.contact_id}::uuid`;
    if (!contact) return settle('skipped', 'channel');
    const consent = consentRefusal(contact, new Date(0));
    if (consent) return settle('skipped', consent);
    if (await isSuspended(tx, accountId)) return settle('blocked', 'workspace_suspended');
    const instagram = link.channel === 'instagram';
    let template: TemplateRow | null = null;
    if (instagram) {
      // Off, or turned off and on again after the link was made: "Also on Instagram", or the reminders as a whole.
      if ([settings.instagramSince, settings.enabledAt].some((since) => !since || link.created_at <= since)) return settle('skipped', 'disabled');
      // A paused chat can hold it for long while the customer keeps writing.
      if (link.created_at.getTime() <= now.getTime() - MAX_LINK_AGE_DAYS * 86_400_000) return settle('skipped', 'link_too_old');
      const refusal = await instagramRefusalTx(tx, accountId, link, now);
      if (refusal) return settle('skipped', refusal);
    } else {
      if (!resolveContactSendTarget(contact)) return settle('blocked', 'no_address');
      const conversation = await pickConversation(tx, accountId, contact.id, link.conversation_id, true);
      // The chat the link was sent in, on WhatsApp; never another one.
      if (!conversation || conversation.id !== link.conversation_id || conversation.channel !== 'whatsapp') return settle('skipped', 'channel');
      let config;
      try {
        assertWhatsAppConversation(conversation);
        config = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id);
      } catch (error) {
        if (error instanceof NoNumberError) return settle('blocked', 'number_unavailable');
        throw error;
      }
      if (isNumberDisconnected(config)) return settle('blocked', 'number_unavailable');
      if (!windowOpen(conversation, now)) {
        if (!settings.template) return settle('blocked', 'no_template');
        template = await loadTemplate(tx, accountId, settings.template.name, settings.template.language);
        const refusal = orderTemplateOutcome(template, config, 'UTILITY');
        if (refusal) return settle('blocked', refusal.reason);
      }
    }
    const until = guard ? quietHoldUntil(guard, contact.phone, now) : null;
    if (until) {
      if (link.expires_at && until.getTime() >= link.expires_at.getTime() - MIN_LEFT_MS) return settle('skipped', 'quiet_hours');
      await tx.$executeRaw`UPDATE payment_link_reminders SET due_at=${until} WHERE account_id=${accountId}::uuid AND id=${reminderId}::uuid`;
      // Named after this job, which may itself be the wake-up run early by a slow clock: its own key would queue nothing.
      await enqueueLinkReminderTx(tx, accountId, reminderId, `payrem:${link.id}:${row.slot}:guard:${until.getTime()}:${jobId}`, guardWakeAt(until));
      return { kind: 'done', code: 'held_quiet_hours' };
    }
    return { kind: 'send', link, slot: row.slot, contactId: contact.id, conversationId: link.conversation_id, name: contact.name || '-', template, instagram };
  });
}

/** Runs one reminder job. Returns the code of what happened (tests and the log line). */
export async function handleLinkReminderJob(accountId: string, payload: { reminderId: string }, meta: { jobId: string; attempts: number; maxAttempts: number }, now = new Date()): Promise<string> {
  const { reminderId } = payload;
  const code = await runReminder(accountId, reminderId, meta, now);
  if (code !== 'sent') console.info('[payment-reminder] not sent', { reminderId, code });
  return code;
}

async function runReminder(accountId: string, reminderId: string, meta: { jobId: string; attempts: number; maxAttempts: number }, now: Date): Promise<string> {
  const lastAttempt = meta.attempts >= meta.maxAttempts;
  const settle = (status: ReminderStatus, reason: string | null) => worker(accountId, (tx) => settleTx(tx, accountId, reminderId, status, reason, now));
  const plan = await planReminder(accountId, reminderId, await loadActiveSendGuard(accountId), meta.jobId, now);
  if (plan.kind === 'uncertain') {
    if (!lastAttempt) throw new UncertainDispatchError();
    return 'outcome_unknown';
  }
  if (plan.kind === 'done') return plan.code;
  const { link, template } = plan;
  const amount = formatMoney(minorFromDb(link.amount_minor), link.currency);
  const url = link.short_url!;
  /** The last look, directly before the provider call: a link paid or closed since the checks gets no reminder. */
  const beforeSend = async () => {
    const closed = await worker(accountId, async (tx) => {
      const fresh = await readLinkTx(tx, accountId, link.id);
      return linkClosed(fresh, now) ?? (plan.instagram ? await instagramRefusalTx(tx, accountId, fresh, now) : null);
    })
      .catch(() => 'check_failed'); // nothing was sent: not an unclear send
    if (closed) throw new NotDispatchedError(closed);
  };
  /** Automated replies are paused: nothing is sent and the row stays, until they are resumed or the window or link ends. */
  const holdPaused = async () => {
    const until = new Date(now.getTime() + PAUSED_RETRY_MS);
    await worker(accountId, async (tx) => {
      await tx.$executeRaw`UPDATE payment_link_reminders SET due_at=${until} WHERE account_id=${accountId}::uuid AND id=${reminderId}::uuid AND status='queued'`;
      await enqueueLinkReminderTx(tx, accountId, reminderId, `payrem:${link.id}:${plan.slot}:paused:${meta.jobId}`, until);
    });
    return 'held_paused';
  };
  if (plan.instagram) {
    if (await botRepliesPaused(accountId, plan.conversationId)) return holdPaused();
    // A payment whose webhook never came is only known at the provider. No answer means no reminder yet.
    try {
      const pending = await paymentUnderWay(accountId, link.id).catch((error: unknown) => {
        // Once more after refused keys: a PayU token can end early, and the refusal made us forget it.
        if (error instanceof PaymentLinkError && error.code === 'provider_auth') return paymentUnderWay(accountId, link.id);
        throw error;
      });
      if (pending) {
        await settle('skipped', pending);
        return pending;
      }
    } catch (error) {
      const code = error instanceof PaymentLinkError && FINAL_PROVIDER_CODES.includes(error.code) ? error.code : null;
      if (!code && !lastAttempt) throw error;
      await settle('failed', code ?? 'check_failed');
      return code ?? 'check_failed';
    }
  }
  const db = createAdminClient({ accountId, role: 'owner' });
  const userId = await resolveAuditUserId(db, accountId);
  const base = { accountId, userId, conversationId: plan.conversationId, contactId: plan.contactId, serviceMessage: true as const, beforeSend };
  const t = getT('OrderNotices');
  try {
    if (plan.instagram) await instagramFlowSend(linkReminderIntentKey(link.id, plan.slot), {
      kind: 'payment_link', args: { ...base, message: t('paymentReminderCard', { amount }), url, text: t('paymentReminder', { amount, url }) },
    });
    else await dispatchOnce(accountId, linkReminderIntentKey(link.id, plan.slot), () => {
      if (!template) return engineSendText({ ...base, text: t('paymentReminder', { amount, url }) });
      // {{1}} customer name, {{2}} what it is for, {{3}} the amount, {{4}} the payment link.
      const about = link.description || (link.order_id ? orderReference({ id: link.order_id, external_id: link.order_external_id }) : '-');
      const body = followupBodyValues(template, [plan.name, about, amount, url]);
      const headerVar = template.header_type === 'text' && extractVariableIndices(template.header_content ?? '').length > 0;
      return engineSendTemplate({
        ...base, templateName: template.name, language: template.language ?? undefined, params: body, bodyValuesOnly: false,
        messageParams: { body, ...(headerVar ? { headerText: plan.name.slice(0, 60) } : {}) },
      });
    });
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await settle('outcome_unknown', 'uncertain');
      if (!lastAttempt) throw error;
      return 'outcome_unknown';
    }
    if (error instanceof NotDispatchedError) {
      const failed = error.message === 'check_failed';
      await settle(failed ? 'failed' : 'skipped', error.message);
      return error.message;
    }
    // Refused by the Instagram sender's own checks, before any intent (never thrown on the WhatsApp path).
    if (plan.instagram && !isConsentSuppressed(error)) {
      if (error instanceof BotRepliesPausedError) return holdPaused();
      const refused = paymentLinkErrorFromInstagram(error);
      const code = error instanceof WorkspaceSuspendedError ? 'workspace_suspended'
        : refused instanceof PaymentLinkError ? refused.code : null;
      if (code) {
        await settle(code === 'window_closed' ? 'skipped' : 'blocked', code);
        return code;
      }
    }
    if (!rejectedByProvider(error)) throw error; // the intent decides on the next attempt
    const [status, reason] = isConsentSuppressed(error) ? ['skipped', suppressedReason(error, 'opted_out')] as const : ['failed', 'provider_rejected'] as const;
    await settle(status, reason);
    return reason;
  }
  await settle('sent', null);
  return 'sent';
}
