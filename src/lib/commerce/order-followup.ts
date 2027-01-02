/**
 * commerce.order_followup (design §3, T5): the customer notices after a
 * staff-recorded dispatch or delivery, the feedback request a day after
 * delivery, and the product follow-up after the product's follow_up_after_days.
 *
 * Same pipeline as the appointment messages (Phase 7 D5, D6, D14):
 * - every refusal is decided before dispatchOnce and recorded in the
 *   order_messages ledger (one row per order and kind), so a plain refusal is
 *   never mistaken for an ambiguous send;
 * - the send goes through dispatchOnce('order:<id>:<kind>'): accepted settles
 *   'sent', a provider 4xx 'failed', anything else 'outcome_unknown', never
 *   re-sent; an admin's resolution of a ledger row is final;
 * - consent: refused for a blocked contact, or one who opted out after paying
 *   (after ordering, for an unpaid legacy order); a suspended workspace blocks;
 * - text only inside the customer window (< 23 h); outside it the
 *   workspace's order_notice_templates[kind] (Phase 9), which must be an
 *   approved UTILITY template; none set -> blocked/no_template. The product
 *   follow-up is always the product's own UTILITY template.
 * - the dispatched notice names the courier tracking link when a live
 *   shipment has an AWB, else the staff tracking note.
 * - repeat_purchase (Phase 9 D13) is marketing: always the workspace's
 *   approved MARKETING template (never free text, even inside the window),
 *   only for an order whose customer ticked the opt-in at checkout, and never
 *   for a contact who opted out at any time or is blocked. It is not a
 *   service message, so an agent's takeover of the chat holds it back: it is
 *   recorded blocked/bot_paused before any outbound intent exists, and is
 *   not sent later when the bot resumes.
 * - a Shopify or WooCommerce order gets nothing from here, with one exception
 *   (v1.4-j, WINBACK_REMINDERS_ENABLED): repeat_purchase, queued by
 *   external-reorder.ts. It stops when the workspace cleared the setting or the
 *   buyer ordered again, takes consent from contact-marketing-consent.ts, and
 *   opens a chat for a buyer who has none.
 * - while that switch or PRODUCT_PICKS_ENABLED is on, no repeat_purchase (of any
 *   shop) within a day of the contact's win-back message or recommended product,
 *   and the reverse (marketing-gap.ts).
 * Logs carry ids and codes only.
 */
import { isExternalOrderSource } from '@/lib/integrations/external-orders';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { botPausedSql } from '@/lib/inbox/spam/config';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { digitalDownloadUrl, orderDigitalItemsTx } from './digital-delivery';
import { engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { appointmentTemplateRefusal } from '@/lib/appointments/template-check';
import { isSuspended } from '@/lib/billing/suspension';
import { backUpSend, type WhatsAppOutcome } from '@/lib/fallback/after-send';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { contactMarketingRefusalTx, newestMarketingAnswerTx, resolveBuyerConversation } from './contact-marketing-consent';
import { externalReorderDaysTx } from './external-reorder';
import { marketingConsentRefusal } from './marketing-consent';
import { lockContactNudgesTx, recentNudgeTx } from './marketing-gap';
import { productPicksEnabled } from './product-picks-config';
import { storeOrderNumber } from './store-order';
import { winbackRemindersEnabled } from './winback-config';
import { shipmentTrackingUrl } from '@/lib/fulfilment/types';
import { getT } from '@/lib/i18n/translate';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import type { MessageTemplate } from '@/types';

export const ORDER_FOLLOWUP_KINDS = ['dispatched', 'delivered', 'feedback', 'product_follow_up', 'repeat_purchase', 'digital_delivery'] as const;
export type OrderFollowupKind = (typeof ORDER_FOLLOWUP_KINDS)[number];

/** Kinds with a workspace template setting (order_notice_templates.kind). */
export const NOTICE_TEMPLATE_KINDS = ['dispatched', 'delivered', 'feedback', 'repeat_purchase', 'abandoned_cart', 'cod_confirm', 'back_in_stock', 'review_request', 'digital_delivery', 'price_drop'] as const;
export type NoticeTemplateKind = (typeof NOTICE_TEMPLATE_KINDS)[number];

/** The template category each notice kind needs (D13: the reorder reminder is marketing). */
export const NOTICE_TEMPLATE_CATEGORY: Record<NoticeTemplateKind, 'UTILITY' | 'MARKETING'> = {
  dispatched: 'UTILITY', delivered: 'UTILITY', feedback: 'UTILITY', repeat_purchase: 'MARKETING',
  // Store plan Phase 3: the abandoned-cart reminder is marketing; the COD confirmation asks about an order already placed.
  abandoned_cart: 'MARKETING', cod_confirm: 'UTILITY',
  // Store plan Phase 3: the back-in-stock message is marketing (sent only to buyers who asked for it on WhatsApp).
  back_in_stock: 'MARKETING',
  // Store plan Phase 3: the review request is marketing (it asks for a rating; the template only asks for a reply of 1 to 5).
  review_request: 'MARKETING',
  // Store plan Phase 8: the download link of a digital product the customer already paid for (a utility message).
  digital_delivery: 'UTILITY',
  // Store plan Phase 8: the wishlist price-drop nudge is marketing (sent only to a contact who saved the product and has not opted out).
  price_drop: 'MARKETING',
};

/** The tracking page for an AWB; defined once in fulfilment/types. */
export { shipmentTrackingUrl };

/** Dedupe ofu:<orderId>:<kind>, queued by the dispatch and deliver transactions (run_at for the later ones). */
export interface OrderFollowupJobPayload {
  orderId: string;
  kind: OrderFollowupKind;
}

/** The customer window counts as open only below 23h (Phase 7 D6). */
export const OPEN_WINDOW_MS = 23 * 3_600_000;

export type OrderMessageStatus = 'sent' | 'skipped' | 'blocked' | 'failed' | 'outcome_unknown';
export type Outcome = { status: OrderMessageStatus; reason: string | null };

export interface FollowupOrderRow {
  status: string;
  refund_state: string;
  feedback_score: number | null;
}

/** Why this kind no longer applies to the order (a skip code), or null. */
export function followupApplies(order: FollowupOrderRow, kind: OrderFollowupKind): string | null {
  if (kind === 'digital_delivery') {
    // Sent once the order is paid; a fully refunded order gets no download.
    if (!['paid', 'partially_shipped', 'dispatched', 'fulfilled'].includes(order.status)) return 'stale_status';
    return order.refund_state === 'full' ? 'refunded' : null;
  }
  if (kind === 'dispatched') return order.status === 'dispatched' || order.status === 'partially_shipped' ? null : 'stale_status';
  if (order.status !== 'fulfilled') return 'stale_status';
  if (order.refund_state === 'full' && kind !== 'delivered') return 'refunded';
  if (kind === 'feedback' && order.feedback_score != null) return 'feedback_recorded';
  return null;
}

/** Consent (D5): a blocked contact, or an opt-out after the purchase, refuses the message. */
export function consentRefusal(contact: { blocked_at: Date | null; opted_out_at: Date | null }, purchasedAt: Date): string | null {
  if (contact.blocked_at) return 'contact_blocked';
  if (contact.opted_out_at && contact.opted_out_at.getTime() > purchasedAt.getTime()) return 'opted_out';
  return null;
}

/**
 * The marketing reminder is not a service message, so an agent's takeover of
 * the chat (conversations.bot_paused) holds it back: blocked/bot_paused. The
 * order notices are service messages and still go.
 */
export function agentHoldRefusal(kind: OrderFollowupKind | 'review_request' | 'price_drop', botPaused: boolean): string | null {
  return (kind === 'repeat_purchase' || kind === 'review_request' || kind === 'price_drop') && botPaused ? 'bot_paused' : null;
}

type CheckedTemplate = Pick<MessageTemplate,
  'category' | 'body_text' | 'header_type' | 'header_content' | 'header_media_url' | 'buttons' | 'template_kind' | 'cards' | 'lto'>;

export interface TemplateRow extends CheckedTemplate {
  name: string;
  language: string | null;
  status: string | null;
  waba_id: string | null;
}

/**
 * Why a template cannot carry an order message (blocked), or null. Same rules
 * as appointment messages, but a variable URL button is refused outright
 * (an order message has nothing to fill it with).
 */
export function orderTemplateOutcome(template: TemplateRow | null, number: object,
  category: 'UTILITY' | 'MARKETING' = 'UTILITY'): Outcome | null {
  if (!template) return { status: 'blocked', reason: 'template_not_found' };
  if (String(template.status ?? '').toUpperCase() !== 'APPROVED') return { status: 'blocked', reason: 'template_not_approved' };
  if (category === 'MARKETING' && String(template.category ?? '').toUpperCase() !== 'MARKETING')
    return { status: 'blocked', reason: 'category' };
  // The structural rules (headers, buttons, kinds) are the same for both categories.
  const refusal = appointmentTemplateRefusal(category === 'MARKETING' ? { ...template, category: 'Utility' as const } : template,
    'https://invalid.invalid');
  if (refusal === 'not_utility') return { status: 'blocked', reason: 'category' };
  if (refusal) return { status: 'blocked', reason: 'template_refused' };
  if ((template.buttons ?? []).some((b) => b.type === 'URL' && extractVariableIndices(b.url).length > 0))
    return { status: 'blocked', reason: 'template_refused' };
  if (templateSendRefusal(template as { template_kind?: MessageTemplate['template_kind'] }, 'automation'))
    return { status: 'blocked', reason: 'template_refused' };
  try {
    assertTemplateOnNumber(template, number);
  } catch {
    return { status: 'blocked', reason: 'template_wrong_number' };
  }
  return null;
}

/** What a backup SMS of an order message can say (v2.3-d), in the order of the message's own values. Only two kinds have a link. */
const FALLBACK_FIELDS = ['customer_name', 'product_name', 'order_number', 'link'] as const;
export const orderFallbackFields = (kind: OrderFollowupKind): readonly string[] =>
  FALLBACK_FIELDS.slice(0, kind === 'dispatched' || kind === 'digital_delivery' ? 4 : 3);

/** Positional body values: {{1}} customer name, {{2}} product, {{3}} order reference; cut to what the template uses. */
export function followupBodyValues(template: Pick<MessageTemplate, 'body_text'>, values: string[]): string[] {
  const indices = extractVariableIndices(template.body_text ?? '');
  const count = indices.length ? Math.max(...indices) : 0;
  return Array.from({ length: count }, (_, i) => (values[i] ?? '-').slice(0, 1000) || '-');
}

export function orderReference(order: { id: string; external_id: string | null }): string {
  return order.external_id ? `#${order.external_id}` : order.id.slice(0, 8).toUpperCase();
}

/** Free-form text inside the window (customer-facing, in the workspace's app locale). */
export function followupText(kind: 'dispatched' | 'delivered' | 'feedback' | 'digital_delivery',
  values: { ref: string; tracking: string | null; trackingUrl?: string | null }): string {
  const t = getT('OrderNotices');
  // The download link travels in trackingUrl (one signed link per order).
  if (kind === 'digital_delivery') return t('digitalDelivery', { ref: values.ref, url: values.trackingUrl ?? '' });
  if (kind === 'dispatched') {
    if (values.trackingUrl) return t('dispatchedWithLink', { ref: values.ref, url: values.trackingUrl });
    return values.tracking ? t('dispatchedWithTracking', { ref: values.ref, tracking: values.tracking }) : t('dispatched', { ref: values.ref });
  }
  if (kind === 'delivered') return t('delivered', { ref: values.ref });
  return t('feedback', { ref: values.ref });
}

type Plan =
  | { kind: 'done' }
  /** `unarmed`: accepted, but perhaps the worker died before the backup SMS was armed. */
  | { kind: 'settle'; outcome: Outcome; uncertain?: boolean; unarmed?: boolean }
  | { kind: 'send'; contactId: string; conversationId: string; text: string | null; template: TemplateRow | null; values: string[];
      marketing: boolean }
  // A store buyer without a WhatsApp chat: it is opened on this number just before the send.
  | { kind: 'send'; contactId: string; conversationId: null; buyer: { phone: string | null; configId: string }; text: null;
      template: TemplateRow | null; values: string[]; marketing: true };

async function settleTx(tx: TenantTransaction, accountId: string, orderId: string, kind: OrderFollowupKind, outcome: Outcome) {
  await tx.$executeRaw`INSERT INTO order_messages(account_id,order_id,kind,status,reason)
    VALUES(${accountId}::uuid,${orderId}::uuid,${kind},${outcome.status},${outcome.reason})
    ON CONFLICT(account_id,order_id,kind) DO UPDATE SET status=EXCLUDED.status,reason=EXCLUDED.reason,updated_at=now()
    WHERE order_messages.resolved_at IS NULL`;
}

export const worker = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

export const intentKey = (orderId: string, kind: OrderFollowupKind) => `order:${orderId}:${kind}`;

export async function loadTemplate(tx: TenantTransaction, accountId: string, name: string, language: string | null): Promise<TemplateRow | null> {
  const rows = await tx.$queryRaw<TemplateRow[]>`
    SELECT name, language, status, category, body_text, header_type, header_content, header_media_url, buttons,
      template_kind, cards, lto, waba_id
    FROM message_templates WHERE account_id=${accountId}::uuid AND name=${name}
      AND (${language}::text IS NULL OR lower(language)=lower(${language}::text))
    ORDER BY (upper(coalesce(status,''))='APPROVED') DESC, language LIMIT 1`;
  return rows[0] ?? null;
}

/** The workspace's template for a notice kind, or null when none is set. */
export async function noticeTemplate(tx: TenantTransaction, accountId: string, kind: NoticeTemplateKind): Promise<{ name: string; language: string } | null> {
  const [row] = await tx.$queryRaw<{ name: string; language: string }[]>`
    SELECT template_name AS name, language FROM order_notice_templates WHERE account_id=${accountId}::uuid AND kind=${kind}`;
  return row ?? null;
}

/**
 * When the repeat-purchase reminder is due: the smallest repurchase_after_days
 * among the order's products, counted from delivery; null when no product has
 * one. Called by the delivery transactions (scheduleDeliveryFollowups), which
 * queue it as commerce.order_followup kind repeat_purchase. Consent is decided
 * at send time, so a refusal is recorded in the ledger.
 */
export async function repeatPurchaseDueAt(tx: TenantTransaction, accountId: string, orderId: string, deliveredAt: Date): Promise<Date | null> {
  const [row] = await tx.$queryRaw<{ days: number | null }[]>`
    SELECT min(p.repurchase_after_days)::int AS days FROM order_items i
    JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
    JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    WHERE i.account_id=${accountId}::uuid AND i.order_id=${orderId}::uuid AND p.repurchase_after_days IS NOT NULL`;
  return row?.days ? new Date(deliveredAt.getTime() + row.days * 86_400_000) : null;
}

/** The Shopify or WooCommerce store the order came from is still connected. A disconnected one no longer reports what happens to its orders. */
export async function storeConnectedTx(tx: TenantTransaction, accountId: string, order: { source: string; external_store_id: string | null }): Promise<boolean> {
  const [{ connected }] = await tx.$queryRaw<{ connected: boolean }[]>`SELECT CASE ${order.source}::text
    WHEN 'shopify' THEN EXISTS (SELECT 1 FROM shopify_stores WHERE account_id=${accountId}::uuid AND shop_domain=${order.external_store_id} AND uninstalled_at IS NULL)
    ELSE EXISTS (SELECT 1 FROM woocommerce_stores WHERE account_id=${accountId}::uuid AND id::text=lower(${order.external_store_id})) END AS connected`;
  return connected;
}

/** Why a store order's reorder reminder no longer applies (a skip code), or null. */
async function externalReorderSkipTx(tx: TenantTransaction, accountId: string,
  order: FollowupOrderRow & { id: string; contact_id: string | null; created_at: Date; source: string; external_store_id: string | null }): Promise<string | null> {
  if (await externalReorderDaysTx(tx, accountId) === null) return 'reorder_off';
  if (order.status !== 'dispatched' && order.status !== 'fulfilled') return 'stale_status';
  if (order.refund_state === 'full') return 'refunded';
  // Queued up to a year ahead. A store disconnected since then no longer reports new orders, and its merchant is done with it.
  if (!(await storeConnectedTx(tx, accountId, order))) return 'store_disconnected';
  return (await newerOrderTx(tx, accountId, order)) ? 'order_placed' : null;
}

/** Whether the customer has ordered again since. */
async function newerOrderTx(tx: TenantTransaction, accountId: string, order: { id: string; contact_id: string | null; created_at: Date }): Promise<boolean> {
  const [{ newer }] = await tx.$queryRaw<{ newer: boolean }[]>`SELECT EXISTS (SELECT 1 FROM orders WHERE account_id=${accountId}::uuid
    AND contact_id=${order.contact_id}::uuid AND id<>${order.id}::uuid AND created_at >= ${order.created_at}
    AND status NOT IN ('cancelled','expired')) AS newer`;
  return newer;
}

/** Whether the backup SMS of a message (v2.3-d) may still go: its rule is still there, and the order would still get the message itself. The SMS asks
 * its own consent, the block and the limits itself, but not the person's answer about marketing: a store order's reminder needs a yes, a shop order's had one. */
export async function orderBackupStopTx(tx: TenantTransaction, accountId: string, orderId: string, kind: OrderFollowupKind): Promise<'source_gone' | 'source_stopped' | 'ordered' | null> {
  const [order] = await tx.$queryRaw<(Parameters<typeof externalReorderSkipTx>[2] & { has_rule: boolean })[]>`
    SELECT id::text AS id, status, refund_state, feedback_score, contact_id::text AS contact_id, created_at, source, external_store_id,
      EXISTS (SELECT 1 FROM order_message_fallbacks r WHERE r.account_id=o.account_id AND r.kind=${kind}) AS has_rule
    FROM orders o WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
  if (!order) return 'source_gone';
  if (!order.has_rule) return 'source_stopped';
  if (kind === 'repeat_purchase' && (await newerOrderTx(tx, accountId, order))) return 'ordered';
  const external = isExternalOrderSource(order.source);
  if (external ? await externalReorderSkipTx(tx, accountId, order) : followupApplies(order, kind)) return 'source_stopped';
  if (kind !== 'repeat_purchase' || !order.contact_id) return null;
  if (!external) return (await newestMarketingAnswerTx(tx, accountId, order.contact_id)) === false ? 'source_stopped' : null;
  const [contact] = await tx.$queryRaw<{ id: string; blocked_at: Date | null; opted_out_at: Date | null }[]>`
    SELECT id::text AS id, blocked_at, opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${order.contact_id}::uuid`;
  return !contact || (await contactMarketingRefusalTx(tx, accountId, contact)) ? 'source_stopped' : null;
}

/** With the switch off a Bodhinox reorder reminder takes no lock and keeps no distance. */
const sharesMarketingGap = (kind: OrderFollowupKind) => kind === 'repeat_purchase' && (winbackRemindersEnabled() || productPicksEnabled());

/** `accepted`: plans a message that Meta has taken already, for its values. */
async function plan(accountId: string, orderId: string, kind: OrderFollowupKind, now: Date, accepted = false): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    const [order] = await tx.$queryRaw<(FollowupOrderRow & {
      id: string; external_id: string | null; external_number: string | null; contact_id: string | null; conversation_id: string | null;
      whatsapp_config_id: string | null; paid_at: Date | null; created_at: Date; tracking_note: string | null;
      marketing_opt_in: boolean | null; source: string; external_store_id: string | null;
    })[]>`
      SELECT id::text AS id, external_id, external_number, status, refund_state, feedback_score, contact_id::text AS contact_id,
        conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id, paid_at, created_at, tracking_note,
        marketing_opt_in, source, external_store_id
      FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
    if (!order) return { kind: 'done' };
    // A Shopify or WooCommerce order: the store writes to its own buyer, except for the reorder reminder a workspace turned on.
    const external = isExternalOrderSource(order.source);
    if (external && !(kind === 'repeat_purchase' && winbackRemindersEnabled())) return { kind: 'done' };
    const [existing] = await tx.$queryRaw<{ status: string; resolved_at: Date | null }[]>`
      SELECT status, resolved_at FROM order_messages WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind=${kind}`;
    if (existing?.resolved_at || existing?.status === 'sent') return { kind: 'done' };

    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    const [intent] = await tx.$queryRaw<{ status: string; message_id: string | null }[]>`
      SELECT status, result->>'whatsapp_message_id' AS message_id FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey(orderId, kind)}`}`;
    if (intent?.status === 'accepted') {
      if (!accepted) return { kind: 'settle', outcome: { status: 'sent', reason: null }, unarmed: sendFallbackEnabled() && !!intent.message_id };
    } else if (intent?.status === 'failed') return { kind: 'settle', outcome: { status: 'failed', reason: 'provider_rejected' } };
    else if (intent) return { kind: 'settle', outcome: { status: 'outcome_unknown', reason: 'uncertain' }, uncertain: true };

    const skip = (reason: string): Plan => ({ kind: 'settle', outcome: { status: 'skipped', reason } });
    const block = (reason: string): Plan => ({ kind: 'settle', outcome: { status: 'blocked', reason } });
    const fail = (reason: string): Plan => ({ kind: 'settle', outcome: { status: 'failed', reason } });

    const notApplicable = external ? await externalReorderSkipTx(tx, accountId, order) : followupApplies(order, kind);
    if (notApplicable) return skip(notApplicable);
    if (!order.contact_id) return skip('contact_missing');
    const [contact] = await tx.$queryRaw<{ id: string; name: string | null; phone: string | null; wa_user_id: string | null;
      blocked_at: Date | null; opted_out_at: Date | null; archived_at: Date | null }[]>`
      SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at, archived_at FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${order.contact_id}::uuid`;
    if (!contact) return skip('contact_missing');
    const consent = external ? await contactMarketingRefusalTx(tx, accountId, contact)
      : kind === 'repeat_purchase' ? marketingConsentRefusal(order, contact)
        : consentRefusal(contact, order.paid_at ?? order.created_at);
    if (consent) return skip(consent);
    // A07 (152): no marketing to an archived contact; the notices about an order still go.
    if (kind === 'repeat_purchase' && contact.archived_at) return skip('contact_archived');
    if (sharesMarketingGap(kind)) {
      await lockContactNudgesTx(tx, accountId, contact.id);
      if (await recentNudgeTx(tx, accountId, contact.id, ['winback', 'product_pick'])) return skip('cooldown');
    }
    if (await isSuspended(tx, accountId)) return block('workspace_suspended');
    if (!resolveContactSendTarget(contact)) return fail('no_address');

    // The order's own conversation first, else the contact's most recent one.
    const [conversation] = await tx.$queryRaw<{ id: string; whatsapp_config_id: string | null; channel: string;
      last_customer_at: Date | null; bot_paused: boolean }[]>`
      SELECT c.id::text AS id, c.whatsapp_config_id::text AS whatsapp_config_id, c.channel, ${botPausedSql('c')},
        (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
          AND m.sender_type='customer') AS last_customer_at
      FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.contact_id=${contact.id}::uuid
        -- The order's own conversation whatever its channel (an Instagram one is refused below),
        -- else only the contact's WhatsApp conversations.
        AND (c.channel='whatsapp' OR c.id=${order.conversation_id}::uuid)
      ORDER BY (c.id=${order.conversation_id}::uuid) DESC NULLS LAST, last_customer_at DESC NULLS LAST, c.created_at DESC LIMIT 1`;
    if (!conversation && !external) return fail('no_conversation');
    // Staff deleted this chat and the job has not run yet: marketing now would keep it alive.
    if (kind === 'repeat_purchase' && conversation && await chatBeingDeleted(tx, accountId, conversation.id)) return fail('no_conversation');
    // Decided here, before any outbound intent: the send path would refuse it
    // later inside dispatchOnce and leave an ambiguous intent for a message that never left.
    const held = conversation ? agentHoldRefusal(kind, conversation.bot_paused) : null;
    if (held) return block(held);
    let config;
    try {
      if (conversation) assertWhatsAppConversation(conversation);
      config = await getNumberConfig(tx, accountId, conversation?.whatsapp_config_id ?? order.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return fail('number_unavailable');
      throw error;
    }
    if (isNumberDisconnected(config)) return fail('number_unavailable');
    if (external || !conversation) {
      const setting = await noticeTemplate(tx, accountId, 'repeat_purchase');
      if (!setting) return block('no_template');
      const template = await loadTemplate(tx, accountId, setting.name, setting.language);
      const refusal = orderTemplateOutcome(template, config, NOTICE_TEMPLATE_CATEGORY.repeat_purchase);
      if (refusal) return { kind: 'settle', outcome: refusal };
      // Its lines name no Bodhinox product, and a WooCommerce external_id also holds the store's id: only the store's own number is shown.
      const number = storeOrderNumber(order);
      const message = { kind: 'send' as const, contactId: contact.id, template, text: null, marketing: true as const,
        values: [contact.name || '-', await firstItemName(tx, accountId, orderId) ?? '-', number ? `#${number}` : order.id.slice(0, 8).toUpperCase()] };
      return conversation ? { ...message, conversationId: conversation.id }
        : { ...message, conversationId: null, buyer: { phone: contact.phone, configId: config.id } };
    }
    const last = conversation.last_customer_at ? new Date(conversation.last_customer_at).getTime() : NaN;
    const windowOpen = Number.isFinite(last) && now.getTime() - last < OPEN_WINDOW_MS;
    const ref = orderReference(order);

    if (kind !== 'product_follow_up') {
      const marketing = kind === 'repeat_purchase';
      let trackingUrl: string | null = null;
      if (kind === 'digital_delivery') trackingUrl = digitalDownloadUrl(accountId, orderId);
      if (kind === 'dispatched') {
        // A live courier shipment's AWB (Phase 9); a cancelled or failed shipment has no link.
        const [shipment] = await tx.$queryRaw<{ awb: string | null }[]>`
          SELECT awb FROM order_shipments WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid
            AND create_state NOT IN ('failed','cancelled') AND awb IS NOT NULL
          ORDER BY created_at DESC LIMIT 1`;
        trackingUrl = shipmentTrackingUrl(shipment?.awb);
      }
      // {{1}} customer, {{2}} product, {{3}} order reference, {{4}} tracking link or note (dispatched only).
      const values = async () => {
        const product = marketing ? await repeatProduct(tx, accountId, orderId)
          : kind === 'digital_delivery' ? (await orderDigitalItemsTx(tx, accountId, orderId))[0]?.name ?? null : await firstItemName(tx, accountId, orderId);
        return [contact.name || '-', product ?? '-', ref,
          ...(kind === 'dispatched' ? [trackingUrl ?? order.tracking_note ?? '-'] : kind === 'digital_delivery' ? [trackingUrl ?? '-'] : [])];
      };
      // The text names its values itself; only a backup SMS needs them.
      if (windowOpen && kind !== 'repeat_purchase')
        return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template: null, values: sendFallbackEnabled() ? await values() : [], marketing,
          text: followupText(kind, { ref, tracking: order.tracking_note, trackingUrl }) };
      const setting = await noticeTemplate(tx, accountId, kind);
      if (!setting) return block('no_template');
      const template = await loadTemplate(tx, accountId, setting.name, setting.language);
      const refusal = orderTemplateOutcome(template, config, NOTICE_TEMPLATE_CATEGORY[kind]);
      if (refusal) return { kind: 'settle', outcome: refusal };
      return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template, text: null, marketing, values: await values() };
    }
    const [product] = await tx.$queryRaw<{ name: string; template: string; language: string | null }[]>`
      SELECT p.name, p.follow_up_template AS template, p.follow_up_template_language AS language FROM order_items i
      JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
      JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
      WHERE i.account_id=${accountId}::uuid AND i.order_id=${orderId}::uuid AND p.follow_up_template IS NOT NULL
      ORDER BY i.id LIMIT 1`;
    if (!product) return skip('no_template');
    const template = await loadTemplate(tx, accountId, product.template, product.language);
    const refusal = orderTemplateOutcome(template, config);
    if (refusal) return { kind: 'settle', outcome: refusal };
    return { kind: 'send', contactId: contact.id, conversationId: conversation.id, template, text: null, marketing: false,
      values: [contact.name || '-', product.name, ref] };
  });
}

async function firstItemName(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ name: string }[]>`
    SELECT name FROM order_items WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid ORDER BY id LIMIT 1`;
  return row?.name ?? null;
}

/** The product the reorder reminder is about: the one with the shortest repurchase interval. */
async function repeatProduct(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ name: string }[]>`
    SELECT p.name FROM order_items i
    JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
    JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    WHERE i.account_id=${accountId}::uuid AND i.order_id=${orderId}::uuid AND p.repurchase_after_days IS NOT NULL
    ORDER BY p.repurchase_after_days, i.id LIMIT 1`;
  return row?.name ?? null;
}

/**
 * Run one order message job. Throws UncertainDispatchError for an ambiguous
 * send after recording 'outcome_unknown' (the job retries only to re-read the
 * intent, never to send again); on the last attempt it returns quietly so
 * the ledger row is what staff see.
 */
export async function handleOrderFollowupJob(
  accountId: string,
  payload: OrderFollowupJobPayload,
  meta: { attempts: number; maxAttempts: number },
  now = new Date(),
): Promise<Outcome | null> {
  const { orderId, kind } = payload;
  const settle = (outcome: Outcome) => worker(accountId, (tx) => settleTx(tx, accountId, orderId, kind, outcome));
  const uncertain = async () => {
    await settle({ status: 'outcome_unknown', reason: 'uncertain' });
    if (meta.attempts < meta.maxAttempts) throw new UncertainDispatchError();
  };
  const first = await plan(accountId, orderId, kind, now);
  // Goes the normal way once more: dispatchOnce gives the stored answer and sends nothing. When no plan comes out any more, it stays without a backup.
  const accepted = first.kind === 'settle' && !!first.unarmed;
  const again = accepted ? await plan(accountId, orderId, kind, now, true) : null;
  const p = again?.kind === 'send' && again.conversationId ? again : first;
  if (p.kind === 'done') return null;
  if (p.kind === 'settle') {
    if (p.uncertain) {
      await uncertain();
      return p.outcome;
    }
    await settle(p.outcome);
    return p.outcome;
  }

  const conversationId = p.conversationId ?? await resolveBuyerConversation(accountId, { contactId: p.contactId, ...p.buyer });
  if (!conversationId) {
    const outcome: Outcome = { status: 'failed', reason: 'no_conversation' };
    await settle(outcome);
    return outcome;
  }
  if (sharesMarketingGap(kind) && !accepted) {
    // Once more just before the send, and claimed in the same step: from here on a win-back sees this one. The row says
    // 'uncertain' until the result is known, which is also the truth if this process dies.
    const held = await worker(accountId, async (tx) => {
      await lockContactNudgesTx(tx, accountId, p.contactId);
      const recent = await recentNudgeTx(tx, accountId, p.contactId, ['winback', 'product_pick']);
      await settleTx(tx, accountId, orderId, kind, recent ? { status: 'skipped', reason: 'cooldown' } : { status: 'outcome_unknown', reason: 'uncertain' });
      return recent;
    });
    if (held) return { status: 'skipped', reason: 'cooldown' };
  }
  const db = createAdminClient({ accountId, role: 'owner' });
  const userId = await resolveAuditUserId(db, accountId);
  // A marketing reminder is not a service message: an agent's takeover of the chat holds it back.
  const base = { accountId, userId, conversationId, contactId: p.contactId,
    ...(p.marketing ? {} : { serviceMessage: true as const }) };
  // v2.3-d: one backup SMS per order and kind, however often the message is sent again by hand: the key is the same.
  const backUp = (outcome: WhatsAppOutcome) => backUpSend({ accountId, kind: 'order_message', sourceKey: intentKey(orderId, kind), sourceId: orderId, contactId: p.contactId }, outcome, async () => ({
    marketing: p.marketing,
    stored: await worker(accountId, async (tx) => (await tx.$queryRaw<{ rule: unknown }[]>`SELECT rule FROM order_message_fallbacks WHERE account_id=${accountId}::uuid AND kind=${kind}`)[0]?.rule),
    // '-' stands for a value the order does not have: such an SMS does not go.
    lookup: () => (v) => { const value = v.type === 'field' ? p.values[orderFallbackFields(kind).indexOf(v.value)] ?? '' : ''; return value === '-' ? '' : value; },
  }));
  try {
    let sent: { whatsapp_message_id: string } | undefined;
    if (p.text !== null) {
      const text = p.text;
      sent = await dispatchOnce(accountId, intentKey(orderId, kind), () => engineSendText({ ...base, text }));
    } else {
      const template = p.template!;
      const body = followupBodyValues(template, p.values);
      const headerVar = template.header_type === 'text' && extractVariableIndices(template.header_content ?? '').length > 0;
      sent = await dispatchOnce(accountId, intentKey(orderId, kind), () => engineSendTemplate({
        ...base, templateName: template.name, language: template.language ?? undefined, params: body, bodyValuesOnly: false,
        messageParams: { body, ...(headerVar ? { headerText: (p.values[1] ?? '-').slice(0, 60) } : {}) },
      }));
    }
    await backUp({ messageId: sent?.whatsapp_message_id });
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await uncertain();
      return { status: 'outcome_unknown', reason: 'uncertain' };
    }
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      await backUp({ error });
      const outcome: Outcome = { status: 'failed', reason: 'provider_rejected' };
      await settle(outcome);
      return outcome;
    }
    if (isConsentSuppressed(error)) {
      const outcome: Outcome = { status: 'skipped', reason: 'opted_out' };
      await settle(outcome);
      return outcome;
    }
    throw error;
  }
  const outcome: Outcome = { status: 'sent', reason: null };
  await settle(outcome);
  return outcome;
}
