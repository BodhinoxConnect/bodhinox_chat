/**
 * The browse reminder's send (job commerce.browse_reminder, queued by recordProductViewTx; rules in browse-reminder.ts).
 *
 * The wait counts from the buyer's last view: a job that runs sooner queues itself again for then and records nothing.
 *
 * Same pipeline as the price-drop nudge: every refusal is decided before dispatchOnce and recorded on the day's contact_nudges row,
 * the row is claimed before anything leaves, the send goes through dispatchOnce with the stable key browse_reminder:<contact>:<day>,
 * and an unclear outcome closes the row as outcome_unknown and is never sent again by itself. Only an admin's "Send again" in
 * Settings > Needs review, which retires the intent, lets the job plan once more, with every check. Free text inside the 23 h
 * customer window, else the store's approved MARKETING template ({{1}} name, {{2}} product, {{3}} link).
 * Logs carry ids and codes only: no phone number, product name, link or message text.
 */
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import { isSuspended } from '@/lib/billing/suspension';
import { createAdminClient } from '@/lib/data/admin';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import {
  browseDay, browseIntentKey, browseJobKey, browseLookback, browseSubjectKey, BROWSE_NUDGE_KIND, inBrowseCooldown,
  loadBrowseSettingsTx, queueBrowseReminderTx,
} from './browse-reminder';
import { browseReminderEnabled, type NudgeStatus } from './browse-reminder-config';
import { pickConversation, outcomeTx, refuseStopped, rejectedByProvider, stopReason, windowOpen, type ContactRow } from './cart-followup-jobs';
import { contactMarketingRefusalTx } from './contact-marketing-consent';
import { recentNudgeTx } from './marketing-gap';
import { followupBodyValues, loadTemplate, orderTemplateOutcome, worker, type TemplateRow } from './order-followup';
import { shopBaseUrlTx } from './shop-base-url';
import { linkMessageText } from './storefront';

export interface BrowseReminderPayload { contactId: string; /** browseSubjectKey: '<contactId>:<yyyymmdd>'. */ key: string }

/** A job may start this much before its time (clocks of two servers differ) without being moved again. */
const DUE_SLACK_MS = 60_000;

type Settled = Exclude<NudgeStatus, 'pending'>;
type Plan =
  | { kind: 'done'; result: string | null }
  | { kind: 'send'; contactId: string; conversationId: string; text: string | null; template: TemplateRow | null; values: string[] };

/** Close a claimed row. Only a waiting row changes, except that a send known to have gone out replaces outcome_unknown. */
async function closeTx(tx: TenantTransaction, accountId: string, key: string, status: Settled, reason: string | null): Promise<string> {
  [status, reason] = await outcomeTx(tx, accountId, browseIntentKey(key), status, reason);
  await tx.$executeRaw`UPDATE contact_nudges SET status=${status}, reason=${reason}, settled_at=now()
    WHERE account_id=${accountId}::uuid AND kind=${BROWSE_NUDGE_KIND} AND subject_key=${key}
      AND (status='pending' OR (status='outcome_unknown' AND ${status}::text='sent'))`;
  return reason ?? status;
}

function planBrowse(accountId: string, { contactId, key }: BrowseReminderPayload, now: Date): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    const none: Plan = { kind: 'done', result: null };
    // One contact's jobs follow each other, so two of them cannot both pass the 7-day cap.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`contact_nudge:${accountId}:${contactId}`},0))`;

    const [row] = await tx.$queryRaw<{ status: NudgeStatus }[]>`SELECT status FROM contact_nudges
      WHERE account_id=${accountId}::uuid AND kind=${BROWSE_NUDGE_KIND} AND subject_key=${key}`;
    if (row && row.status !== 'pending' && row.status !== 'outcome_unknown') return none;
    const intentKey = `${accountId}:${browseIntentKey(key)}`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${intentKey}`;
    // It went out (also when an admin said so in Needs review): record it, whatever the switch and the settings say now.
    if (intent?.status === 'accepted') return { kind: 'done', result: await closeTx(tx, accountId, key, 'sent', null) };
    if (!browseReminderEnabled()) return none;
    const settings = await loadBrowseSettingsTx(tx, accountId);
    if (!settings.enabled) return none;
    const close = async (status: Settled, reason: string | null): Promise<Plan> =>
      ({ kind: 'done', result: await closeTx(tx, accountId, key, status, reason) });
    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    if (row?.status === 'outcome_unknown') {
      if (intent) return none;
      const cleared = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${intentKey}#reviewed:`}) LIMIT 1`;
      if (!cleared.length) return none;
      await tx.$executeRaw`UPDATE contact_nudges SET status='pending', reason=NULL, settled_at=NULL
        WHERE account_id=${accountId}::uuid AND kind=${BROWSE_NUDGE_KIND} AND subject_key=${key}`;
    }
    if (intent?.status === 'failed') return close('failed', 'provider_rejected');
    if (intent) return close('outcome_unknown', 'uncertain');

    const [contact] = await tx.$queryRaw<ContactRow[]>`
      SELECT c.id::text AS id, c.name, c.phone, c.wa_user_id, c.blocked_at, c.opted_out_at
      FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid`;
    if (!contact) return none;
    const skip = async (reason: string): Promise<Plan> => {
      // Claimed by an earlier attempt, or opened again by "Send again".
      if (row) return close('skipped', reason);
      await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,reason,settled_at)
        VALUES(${accountId}::uuid,${contactId}::uuid,${BROWSE_NUDGE_KIND},${key},'skipped',${reason},now())
        ON CONFLICT (account_id,kind,subject_key) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, settled_at=EXCLUDED.settled_at
        WHERE contact_nudges.status='pending'`;
      return { kind: 'done', result: reason };
    };

    const since = browseLookback(settings.delay, now);
    const [views] = await tx.$queryRaw<{ last: Date | null; cart: boolean | null }[]>`
      SELECT max(viewed_at) AS last, bool_or(cart_seen_at IS NOT NULL) AS cart FROM shop_product_views
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND viewed_at > ${since}`;
    // A row already claimed by an earlier attempt must not stay open.
    if (!views?.last) return row ? skip('view_expired') : none;
    const due = new Date(views.last.getTime() + settings.delay * 60_000);
    if (now.getTime() < due.getTime() - DUE_SLACK_MS) {
      // Looked again on a later day: that day's own job takes over, so one day's job never moves without end.
      if (browseSubjectKey(contactId, browseDay(views.last)) !== key) return row ? skip('still_browsing') : none;
      await queueBrowseReminderTx(tx, accountId, { contactId, key }, `${browseJobKey(key)}:${due.getTime()}`, due);
      return { kind: 'done', result: 'moved' };
    }
    const [product] = await tx.$queryRaw<{ id: string; name: string; handle: string }[]>`
      SELECT p.id::text AS id, p.name, s.handle
      FROM shop_product_views w JOIN shop_products p ON p.account_id=w.account_id AND p.id=w.product_id
      JOIN shop_storefronts s ON s.account_id=w.account_id AND s.published
      WHERE w.account_id=${accountId}::uuid AND w.contact_id=${contactId}::uuid AND w.viewed_at > ${since}
        AND shop_product_live(p.status, p.publish_at, p.hide_at) AND NOT p.is_digital
        AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL
          AND v.price_minor IS NOT NULL AND COALESCE(shop_variant_availability(v.account_id, v.id), 1) > 0)
      ORDER BY w.viewed_at DESC LIMIT 1`;
    if (!product) return skip('product_unavailable');

    const [buying] = await tx.$queryRaw<{ cart: boolean; ordered: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM storefront_sessions WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
          AND order_id IS NULL AND revoked_at IS NULL AND expires_at > ${now} AND jsonb_array_length(cart) > 0) AS cart,
        EXISTS (SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND created_at > ${since}) AS ordered`;
    if (buying.ordered) return skip('order_placed');
    if (views.cart || buying.cart) return skip('has_cart');

    // A yes must be a WhatsApp opt-in or the offers box of an order here; a newer no ends it, also one given to the store.
    const consent = await contactMarketingRefusalTx(tx, accountId, contact, { storeYes: false });
    if (consent) return skip(consent);
    // The later of claim and settle: an admin's "Send again" can go out days after the claim.
    const [last] = await tx.$queryRaw<{ at: Date | null }[]>`
      SELECT max(GREATEST(created_at, COALESCE(settled_at, created_at))) AS at FROM contact_nudges WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
        AND kind=${BROWSE_NUDGE_KIND} AND subject_key<>${key} AND status IN ('pending','sent','outcome_unknown')`;
    if (inBrowseCooldown(last?.at ?? null, now) || await recentNudgeTx(tx, accountId, contactId, ['product_pick'])) return skip('cooldown');

    if (await isSuspended(tx, accountId)) return skip('workspace_suspended');
    if (!resolveContactSendTarget(contact)) return skip('no_address');
    const conversation = await pickConversation(tx, accountId, contactId, null);
    if (!conversation) return skip('no_conversation');
    // Not a service message: an agent's takeover of the chat holds it back.
    if (conversation.bot_paused) return skip('bot_paused');
    let config;
    try {
      assertWhatsAppConversation(conversation);
      config = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return skip('number_unavailable');
      throw error;
    }
    if (isNumberDisconnected(config)) return skip('number_unavailable');

    // A long-lived link: the id address on purpose, which 308s to the product's current slug.
    const url = `${await shopBaseUrlTx(tx, accountId, product.handle)}/p/${product.id}`;
    const open = windowOpen(conversation, now);
    let template: TemplateRow | null = null;
    if (!open) {
      if (!settings.template_name) return skip('no_template');
      template = await loadTemplate(tx, accountId, settings.template_name, settings.language);
      const refusal = orderTemplateOutcome(template, config, 'MARKETING');
      if (refusal) return skip(refusal.reason ?? 'template_refused');
      // Edited since it was saved here: a fourth variable would go out empty.
      if (extractVariableIndices(template?.body_text ?? '').some((n) => n > 3)) return skip('template_refused');
    }

    // Nothing can refuse it any more: claim the row (under the lock) before anything leaves.
    await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key)
      VALUES(${accountId}::uuid,${contactId}::uuid,${BROWSE_NUDGE_KIND},${key}) ON CONFLICT (account_id,kind,subject_key) DO NOTHING`;
    return {
      kind: 'send', contactId, conversationId: conversation.id, template,
      text: open ? linkMessageText(getT('ShopPublic.browseReminder')('text', { product: product.name }), url) : null,
      values: [contact.name || '-', product.name, url],
    };
  });
}

/** Run one reminder: 'sent', 'moved' (the buyer looked again, so it was queued for later), 'uncertain', the reason it was not sent, or null when there was nothing to do. */
export async function handleBrowseReminderJob(accountId: string, payload: BrowseReminderPayload, now = new Date()): Promise<string | null> {
  const p = await planBrowse(accountId, payload, now);
  if (p.kind === 'done') return p.result;
  const settle = (status: Settled, reason: string | null) => worker(accountId, (tx) => closeTx(tx, accountId, payload.key, status, reason));
  const db = createAdminClient({ accountId, role: 'owner' });
  const userId = await resolveAuditUserId(db, accountId);
  const base = { accountId, userId, conversationId: p.conversationId, contactId: p.contactId };
  const key = browseIntentKey(payload.key);
  try {
    if (p.text !== null) {
      const text = p.text;
      await dispatchOnce(accountId, key, refuseStopped(() => engineSendText({ ...base, text })));
    } else {
      const template = p.template!;
      const body = followupBodyValues(template, p.values);
      const headerVar = template.header_type === 'text' && extractVariableIndices(template.header_content ?? '').length > 0;
      await dispatchOnce(accountId, key, refuseStopped(() => engineSendTemplate({
        ...base, templateName: template.name, language: template.language ?? undefined, params: body, bodyValuesOnly: false,
        messageParams: { body, ...(headerVar ? { headerText: (p.values[1] ?? '-').slice(0, 60) } : {}) },
      })));
    }
  } catch (error) {
    if (error instanceof UncertainDispatchError) return settle('outcome_unknown', 'uncertain');
    if (rejectedByProvider(error)) return settle('failed', 'provider_rejected');
    const stop = stopReason(error);
    if (stop) return settle('skipped', stop);
    throw error; // nothing was settled: the job's retry decides from the row and the intent
  }
  return settle('sent', null);
}
