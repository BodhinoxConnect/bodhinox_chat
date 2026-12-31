import { Prisma } from '@prisma/client';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { checkSendGuard, guardWakeAt, releaseUnsent, watchSend } from '@/lib/send-guard/guard';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { automationTemplateRefusal } from '@/lib/automations/template-check';
import { pickBestPhoneMatch } from '@/lib/contacts/dedupe';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { isConsentSuppressed, suppressedReason } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { normalizePhone, parseInternationalPhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import { wooCartEnabled } from '@/lib/integrations/woocommerce/cart-config';
import { formatMoney } from '@/lib/format/money';
import { backUpSend, type WhatsAppOutcome } from '@/lib/fallback/after-send';
import { countsAsMarketing } from '@/lib/fallback/rule';
import { smsCampaignsEnabled, smsLaneKey } from '@/lib/sms/config';
import type { SmsReasonCode, SmsVariable } from '@/lib/sms/types';
import { commerceFollowupsEnabled, followupKey, keepNewestSeriesTx, lockSeriesTx, parseFollowups, queueFollowupTx, stoppedWhileUnclear } from './event-followups';
import { newestMarketingAnswerTx } from './contact-marketing-consent';
import { isCurrencyCode } from './money';
import { isVariableMap, PAYLOAD_FIELD as FIELD, STOP_LINK_FIELD } from './variable-map';

export { isVariableMap };

/**
 * Store events (Shopify, WooCommerce) → WhatsApp template sends.
 *
 * recordCommerceEvent stores each event once (per dedupe key), resolves or
 * creates the contact by phone, applies the consent rule and, when an enabled
 * rule exists, queues a durable 'commerce.event_send' job in the same
 * transaction. The job sends the rule's template once, through an outbound
 * intent keyed by the event id, so an ambiguous outcome is never re-sent.
 *
 * Consent rule (checked when recorded, and again just before sending):
 *  - no usable phone                     → skipped 'no_phone'
 *  - contact blocked                     → skipped 'contact_blocked' (no automated messages at all)
 *  - marketing send = template category MARKETING, or any checkout_abandoned:
 *      contact opted out                 → skipped 'contact_opted_out'
 *      store says no consent (false)     → skipped 'no_marketing_consent'
 *      contact created by this event and
 *      store consent not true            → skipped 'no_marketing_consent'
 *      at send time only, the contact's newest dated answer from any
 *      order, checkout or the shop is no → skipped 'no_marketing_consent'
 *    i.e. marketing needs marketingConsent === true, or an existing contact
 *    that has not opted out and was not refused by the store.
 *  - utility / transactional templates go to any contact that is not blocked.
 *
 * Series (v1.4-c, COMMERCE_FOLLOWUPS_ENABLED): an abandoned checkout may have reminders 2 and 3 (event-followups.ts). The
 * same job carries `step`; each step has its own intent and is queued only in the transaction that records the step
 * before it as sent. An order, opt-out, block, agent takeover, a newer checkout of the same contact or a rule switched off
 * stops the rest; a failed or unclear step ends the series and is never re-sent by itself.
 *
 * WooCommerce carts (v1.4-c) carry `cart_seen_at`: the first reminder waits the rule's delay from the last snapshot.
 *
 * SMS (v2.3-b): a rule with sms_template_id sends its notice by SMS instead of WhatsApp, under the same intent key, so never both. The consent
 * rule above applies as well (a promotional template counts as MARKETING), and sendSms adds the SMS consent, hours and limits. A WhatsApp
 * number, chat or paused bot plays no part. Reminders 2 and 3 are WhatsApp only: such a rule sends none. An abandoned checkout takes a promotional
 * template only. With SMS_CAMPAIGNS_ENABLED off a waiting notice ends as 'disabled', and SMS_MAX_WAIT_HOURS after it was due as 'sms_too_late'.
 *
 * Backup SMS (v2.3-d, lib/fallback): a WhatsApp rule with fallback_rule has one for each message, the reminders included. The event keeps the
 * result of the WhatsApp message: a refused one stays 'failed', and ends the series, also when its backup goes.
 */

export const COMMERCE_EVENT_JOB = 'commerce.event_send';
export const COMMERCE_SOURCES = ['shopify', 'woocommerce'] as const;
export const COMMERCE_EVENTS = ['order_created', 'order_paid', 'order_fulfilled', 'order_cancelled', 'checkout_abandoned'] as const;
export type CommerceSource = (typeof COMMERCE_SOURCES)[number];
export type CommerceEventName = (typeof COMMERCE_EVENTS)[number];
export type CommerceEventStatus = 'received' | 'scheduled' | 'sent' | 'skipped' | 'failed';

/** Reasons stored in commerce_events.reason (translated under Commerce.events.reasons). */
export type CommerceEventReason =
  | 'no_rule' | 'rule_disabled' | 'no_phone' | 'contact_blocked' | 'contact_opted_out' | 'no_marketing_consent'
  | 'template_not_found' | 'template_refused' | 'number_unavailable' | 'bot_paused' | 'checkout_completed'
  | 'contact_missing' | 'provider_rejected' | 'outcome_unknown'
  | 'link_missing' | 'sms_no_phone' | 'sms_refused' | 'sms_too_late'
  | 'cart_emptied' | 'newer_cart' | 'cart_limit' | 'disabled' | 'store_disconnected' | 'customer_redacted' | 'marketing_limit' | 'marketing_off';

/** Flat, minimised event fields a rule can map into template variables. */
export type CommerceEventPayload = Record<string, string | number | boolean | null>;

export interface RecordCommerceEventInput {
  accountId: string;
  source: CommerceSource;
  event: CommerceEventName;
  /** Store order / checkout id. */
  externalId?: string | null;
  /** Unique per store event, e.g. `shopify:<shop>:orders/paid:<order id>`. */
  dedupeKey: string;
  /**
   * Only fields a template may show (order_number, total_minor, currency,
   * status_url, tracking_url, checkout_url, checkout_token, item_count…).
   * Keys are snake_case, values scalars; nested values and extra keys are
   * dropped. For checkout_abandoned include `checkout_token`, and include the
   * same `checkout_token` on the order events of a completed checkout.
   * `order_created_at` and `consent_at` (ISO, when known) date the marketing
   * answer: the order's own time, and the store's date of the answer itself.
   */
  payload: Record<string, unknown>;
  /** International format with a leading +. */
  phone?: string | null;
  name?: string | null;
  email?: string | null;
  /** The store's marketing consent for this customer, when it reports one. A caller may pass false for "unknown" (opt-in only). */
  marketingConsent?: boolean | null;
  /** True only when the buyer said no in this very delivery. Only this ends a yes already recorded for the same event. */
  marketingDeclined?: boolean;
}

export interface RecordCommerceEventResult {
  eventId: string;
  duplicate: boolean;
  status: CommerceEventStatus;
  reason: string | null;
  contactId: string | null;
  scheduledFor: Date | null;
}

const MAX_FIELDS = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keeps flat scalar fields only and adds a formatted `<x>` beside each `<x>_minor` amount. */
export function minimiseCommercePayload(payload: Record<string, unknown>, name?: string | null): CommerceEventPayload {
  const out: CommerceEventPayload = {};
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (Object.keys(out).length >= MAX_FIELDS || !FIELD.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 1000);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean' || value === null) out[key] = value;
  }
  const trimmedName = name?.trim();
  if (trimmedName && out.customer_name === undefined) out.customer_name = trimmedName.slice(0, 200);
  const currency = typeof out.currency === 'string' ? out.currency.toUpperCase() : '';
  if (isCurrencyCode(currency)) {
    for (const [key, value] of Object.entries(out)) {
      const base = key.endsWith('_minor') ? key.slice(0, -'_minor'.length) : '';
      if (base && FIELD.test(base) && out[base] === undefined && typeof value === 'number' && Number.isSafeInteger(value))
        out[base] = formatMoney(value, currency, { locale: 'en' });
    }
  }
  return out;
}

/** Positional body values for the template: variable N gets payload[map[N]]; gaps and blanks become "-". */
export function resolveTemplateVariables(variableMap: unknown, payload: CommerceEventPayload): string[] {
  if (!isVariableMap(variableMap)) return [];
  const indexes = Object.keys(variableMap).map(Number);
  const count = indexes.length ? Math.max(...indexes) : 0;
  return Array.from({ length: count }, (_, i) => {
    const field = variableMap[String(i + 1)];
    const value = field === undefined ? undefined : payload[field];
    const text = value === null || value === undefined ? '' : String(value).trim();
    return text ? text.slice(0, 1000) : '-';
  });
}

/** For the backup SMS, which is stricter: a template that is not known to be utility counts as marketing too. */
export const ruleBackupIsMarketing = (event: CommerceEventName, templateCategory: string | null | undefined): boolean =>
  event === 'checkout_abandoned' || countsAsMarketing(templateCategory);

export function isMarketingSend(event: CommerceEventName, templateCategory: string | null | undefined): boolean {
  return event === 'checkout_abandoned' || (templateCategory ?? '').toUpperCase() === 'MARKETING';
}

/** The consent rule above, as a pure function. Null means the send may go ahead. */
export function consentRefusal(input: {
  event: CommerceEventName;
  templateCategory: string | null | undefined;
  contact: { blocked_at: Date | null; opted_out_at: Date | null; createdNow: boolean } | null;
  marketingConsent?: boolean | null;
}): CommerceEventReason | null {
  if (!input.contact) return 'no_phone';
  if (input.contact.blocked_at) return 'contact_blocked';
  if (!isMarketingSend(input.event, input.templateCategory)) return null;
  if (input.contact.opted_out_at) return 'contact_opted_out';
  if (input.marketingConsent === false) return 'no_marketing_consent';
  if (input.contact.createdNow && input.marketingConsent !== true) return 'no_marketing_consent';
  return null;
}

type ContactRow = { id: string; phone: string; blocked_at: Date | null; opted_out_at: Date | null };

/**
 * Finds the contact by phone, or creates it from the store's data. A contact
 * created here is recorded as the event's created_contact_id (provenance), so a
 * store GDPR redaction can later erase it; an existing contact is never marked.
 */
async function resolveContact(
  tx: TenantTransaction, accountId: string, phone: string | null | undefined, name: string | null | undefined, email: string | null | undefined,
  eventId: string,
): Promise<(ContactRow & { createdNow: boolean }) | null> {
  const sanitized = parseInternationalPhone(phone ?? null);
  const normalized = sanitized ? normalizePhone(sanitized) : '';
  if (!normalized) return null;
  const find = async () => pickBestPhoneMatch(await tx.$queryRaw<ContactRow[]>`
    SELECT id,phone,blocked_at,opted_out_at FROM contacts
    WHERE account_id=${accountId}::uuid AND phone_normalized IN (${Prisma.join(phoneVariants(normalized))})`, sanitized!);
  const existing = await find();
  if (existing) return { ...existing, createdNow: false };
  const cleanEmail = email && /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email.trim()) ? email.trim() : null;
  // Audit user: the default number's owner, else the account owner (as the public API does).
  const created = await tx.$queryRaw<ContactRow[]>`
    INSERT INTO contacts(account_id,user_id,phone,name,email)
    SELECT ${accountId}::uuid,
      COALESCE((SELECT user_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND is_default LIMIT 1), a.owner_user_id),
      ${sanitized}, ${(name?.trim() || sanitized)!.slice(0, 200)}, ${cleanEmail}
    FROM accounts a WHERE a.id=${accountId}::uuid
    ON CONFLICT DO NOTHING RETURNING id,phone,blocked_at,opted_out_at`;
  if (created[0]) {
    await tx.$executeRaw`UPDATE commerce_events SET created_contact_id=${created[0].id}::uuid
      WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid`;
    return { ...created[0], createdNow: true };
  }
  const raced = await find();
  return raced ? { ...raced, createdNow: false } : null;
}

export async function templateCategory(tx: TenantTransaction, accountId: string, name: string, language: string | null): Promise<string | null | undefined> {
  const rows = await tx.$queryRaw<{ category: string | null; language: string | null }[]>`
    SELECT category,language FROM message_templates WHERE account_id=${accountId}::uuid AND name=${name}`;
  if (!rows.length) return undefined;
  const exact = language ? rows.find((r) => (r.language ?? '').toLowerCase() === language.toLowerCase()) : undefined;
  return (exact ?? rows[0]).category;
}

/** The category the consent rule reads; undefined: no such template. */
async function ruleCategory(tx: TenantTransaction, accountId: string, rule: { template_name: string; template_language: string | null; sms_template_id: string | null }): Promise<string | null | undefined> {
  if (!rule.sms_template_id) return templateCategory(tx, accountId, rule.template_name, rule.template_language);
  const [sms] = await tx.$queryRaw<{ category: string }[]>`SELECT category FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${rule.sms_template_id}::uuid`;
  return sms && (sms.category === 'promotional' ? 'MARKETING' : 'UTILITY');
}

/**
 * Records a store event once and schedules its template send. `tx` must be a
 * worker-role tenant transaction:
 *   withTenant({ accountId, role: 'owner' }, tx => recordCommerceEvent(tx, input), getWorkerPrisma())
 * The send job is inserted in the same transaction, so it commits with the event.
 */
export async function recordCommerceEvent(tx: TenantTransaction, input: RecordCommerceEventInput): Promise<RecordCommerceEventResult> {
  if (!UUID.test(input.accountId)) throw new Error('Invalid account');
  if (!(COMMERCE_SOURCES as readonly string[]).includes(input.source) || !(COMMERCE_EVENTS as readonly string[]).includes(input.event))
    throw new Error('Invalid commerce event');
  const dedupeKey = (input.dedupeKey ?? '').trim();
  if (!dedupeKey || dedupeKey.length > 300) throw new Error('Invalid commerce event dedupe key');
  const externalId = input.externalId ? String(input.externalId).slice(0, 200) : null;
  const payload = minimiseCommercePayload(input.payload, input.name);

  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO commerce_events(account_id,source,event,external_id,dedupe_key,payload)
    VALUES(${input.accountId}::uuid,${input.source},${input.event},${externalId},${dedupeKey},${JSON.stringify(payload)}::jsonb)
    ON CONFLICT(account_id,dedupe_key) DO NOTHING RETURNING id`;
  if (!inserted.length) {
    const [existing] = await tx.$queryRaw<{ id: string; status: CommerceEventStatus; reason: string | null; contact_id: string | null; scheduled_for: Date | null }[]>`
      SELECT id,status,reason,contact_id,scheduled_for FROM commerce_events WHERE account_id=${input.accountId}::uuid AND dedupe_key=${dedupeKey}`;
    if (!existing) throw new Error('Commerce event could not be recorded');
    // The buyer took the yes back (say, unticked the box of a checkout already recorded). A repeat that says nothing about
    // consent leaves it, and a later yes changes nothing.
    if (input.marketingDeclined) await tx.$executeRaw`UPDATE commerce_events SET marketing_consent=false,
        payload=payload || jsonb_build_object('consent_at', ${payload.consent_at ?? new Date().toISOString()}::text)
      WHERE id=${existing.id}::uuid AND account_id=${input.accountId}::uuid AND marketing_consent`;
    return { eventId: existing.id, duplicate: true, status: existing.status, reason: existing.reason, contactId: existing.contact_id, scheduledFor: existing.scheduled_for };
  }
  const eventId = inserted[0].id;
  const contact = await resolveContact(tx, input.accountId, input.phone, input.name, input.email, eventId);
  const contactId = contact?.id ?? null;

  const finish = async (status: CommerceEventStatus, reason: CommerceEventReason | null, scheduledFor: Date | null = null) => {
    // The consent inputs are kept so the send-time re-check applies the same rule (see handleCommerceEventJob).
    await tx.$executeRaw`UPDATE commerce_events SET status=${status},reason=${reason},contact_id=${contactId}::uuid,scheduled_for=${scheduledFor},
        marketing_consent=${typeof input.marketingConsent === 'boolean' ? input.marketingConsent : null}::boolean,
        created_contact_id=COALESCE(created_contact_id, ${contact?.createdNow ? contactId : null}::uuid)
      WHERE id=${eventId}::uuid AND account_id=${input.accountId}::uuid`;
    return { eventId, duplicate: false, status, reason, contactId, scheduledFor };
  };

  const [rule] = await tx.$queryRaw<{ enabled: boolean; template_name: string; template_language: string | null; delay_minutes: number; sms_template_id: string | null }[]>`
    SELECT enabled,template_name,template_language,delay_minutes,sms_template_id FROM commerce_event_rules
    WHERE account_id=${input.accountId}::uuid AND source=${input.source} AND event=${input.event}`;
  if (!rule) return finish('skipped', 'no_rule');
  if (!rule.enabled) return finish('skipped', 'rule_disabled');
  const category = await ruleCategory(tx, input.accountId, rule);
  if (category === undefined) return finish('skipped', 'template_not_found');
  const refusal = consentRefusal({ event: input.event, templateCategory: category, contact, marketingConsent: input.marketingConsent });
  if (refusal) return finish('skipped', refusal);

  const scheduledFor = new Date(Date.now() + rule.delay_minutes * 60_000);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${COMMERCE_EVENT_JOB},${input.accountId}::uuid,${JSON.stringify({ eventId })}::jsonb,${`commerce:${eventId}`},${scheduledFor})
    ON CONFLICT(dedupe_key) DO NOTHING`;
  const result = await finish('scheduled', null, scheduledFor);
  // WooCommerce carts do this, and more, in cart-process.ts (keepNewestCart).
  if (input.source === 'shopify' && input.event === 'checkout_abandoned' && contactId && commerceFollowupsEnabled())
    await keepNewestSeriesTx(tx, input.accountId, input.source, contactId, eventId);
  return result;
}

// ---------------------------------------------------------------------------
// Job: send the scheduled template.

type EventRow = {
  id: string; source: CommerceSource; event: CommerceEventName; status: CommerceEventStatus; payload: CommerceEventPayload;
  contact_id: string | null; created_at: Date; marketing_consent: boolean | null; created_contact_id: string | null; scheduled_for: Date | null; clock: Date;
};
type RuleRow = {
  enabled: boolean; template_name: string; template_language: string | null; whatsapp_config_id: string | null; variable_map: unknown;
  delay_minutes: number; followups: unknown; sms_template_id: string | null; fallback_rule: unknown;
};

/**
 * Records a step's result: step 1 on the event, steps 2 and 3 on their own row. Returns the rows changed.
 * An admin's resolution is final. A stop that arrived during the send made the step 'skipped' and is never lost: a message that went
 * out is still recorded as sent, an unclear one is open for review with the stop kept as stopSeriesTx keeps it, anything else leaves the stop.
 */
async function settleTx(tx: TenantTransaction, accountId: string, eventId: string, step: number, status: CommerceEventStatus, reason: CommerceEventReason | null): Promise<number> {
  const from = status === 'sent' || status === 'scheduled' ? ['scheduled', 'skipped'] : ['scheduled'];
  if (step > 1) return tx.$executeRaw`
    UPDATE commerce_event_followups SET status=${status},reason=${status === 'scheduled' ? Prisma.sql`COALESCE(reason,${reason})` : reason},settled_at=${status === 'scheduled' ? null : new Date()}
    WHERE event_id=${eventId}::uuid AND account_id=${accountId}::uuid AND step=${step}::smallint AND status=ANY(${from}::text[])`;
  if (status === 'scheduled') {
    // Locked first: a stop is either seen here, or waits and then finds the event unclear.
    await tx.$queryRaw`SELECT id FROM commerce_events WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid FOR UPDATE`;
    await tx.$executeRaw`INSERT INTO commerce_event_followups(account_id,event_id,step,status,reason,scheduled_for,settled_at)
      SELECT account_id,id,2,'skipped',reason,now(),now() FROM commerce_events
      WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND status='skipped' AND resolved_at IS NULL
      ON CONFLICT DO NOTHING`;
  }
  return tx.$executeRaw`
    UPDATE commerce_events SET status=${status},reason=${reason}
    WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND resolved_at IS NULL AND status=ANY(${from}::text[])`;
}

const followupRows = (tx: TenantTransaction, accountId: string, eventId: string) => tx.$queryRaw<{ step: number; status: string; reason: string | null }[]>`
  SELECT step,status,reason FROM commerce_event_followups WHERE account_id=${accountId}::uuid AND event_id=${eventId}::uuid`;

/** Records a step as sent and queues the next one, when there is one, in the same transaction. */
async function settleSentAndQueueNext(accountId: string, eventId: string, step: number): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const series = commerceFollowupsEnabled();
    // Locks in this order: the contact's series, the rule (so a switch-off waits and then finds the row added here), the event.
    const [of] = series ? await tx.$queryRaw<{ contact_id: string | null }[]>`
      SELECT contact_id FROM commerce_events WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid` : [];
    if (of?.contact_id) await lockSeriesTx(tx, accountId, of.contact_id);
    const [rule] = series ? await tx.$queryRaw<{ followups: unknown; newer: boolean }[]>`
      SELECT r.followups, EXISTS (SELECT 1 FROM commerce_events n WHERE n.account_id=e.account_id AND n.contact_id=e.contact_id AND n.source=e.source
          AND n.event=e.event AND n.status IN ('scheduled','sent') AND (n.created_at,n.id)>(e.created_at,e.id)) AS newer
      FROM commerce_events e
      JOIN commerce_event_rules r ON r.account_id=e.account_id AND r.source=e.source AND r.event=e.event
      WHERE e.id=${eventId}::uuid AND e.account_id=${accountId}::uuid AND e.event='checkout_abandoned' AND r.enabled AND r.sms_template_id IS NULL
      FOR SHARE OF r` : [];
    // Stopped while this reminder was on its way or unclear (the cart was emptied, the store disconnected): no more reminders.
    // A stop takes the same lock on the event, so it is either seen here or finds the row added here.
    const [event] = series ? await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM commerce_events WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid FOR UPDATE` : [];
    const rows = series ? await followupRows(tx, accountId, eventId) : [];
    const stopped = event?.status === 'skipped' || rows.some((r) => r.step === step && r.status === 'skipped') || stoppedWhileUnclear(rows, step) !== null;
    const updated = await settleTx(tx, accountId, eventId, step, 'sent', null);
    // One series per contact: the newest checkout has its own.
    if (!updated || !rule || stopped || rule.newer) return;
    const next = parseFollowups(rule.followups)[step - 1];
    if (next) await queueFollowupTx(tx, { accountId, eventId, step: step + 1, delayMinutes: next.delay_minutes, jobType: COMMERCE_EVENT_JOB });
  }, getWorkerPrisma());
}

/**
 * True when the customer placed an order in this store since the cart began, with any token: bought on another device, or
 * after the session ended. An older order that is only paid or sent now does not count, nor does a draft.
 */
async function orderedSince(tx: TenantTransaction, accountId: string, event: EventRow): Promise<boolean> {
  if (!event.contact_id) return false;
  const rows = await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM commerce_events o
      WHERE o.account_id=${accountId}::uuid AND o.contact_id=${event.contact_id}::uuid AND o.source=${event.source}
        AND o.event IN ('order_created','order_paid','order_fulfilled') AND o.payload->>'order_status' IS DISTINCT FROM 'checkout-draft'
        AND o.created_at > (SELECT created_at FROM commerce_events WHERE account_id=${accountId}::uuid AND id=${event.id}::uuid)
        AND NOT EXISTS (SELECT 1 FROM commerce_events p WHERE p.account_id=o.account_id AND p.contact_id=o.contact_id AND p.source=o.source
          AND p.external_id=o.external_id AND p.event LIKE 'order%' AND p.payload->>'order_status' IS DISTINCT FROM 'checkout-draft'
          AND p.created_at <= (SELECT created_at FROM commerce_events WHERE account_id=${accountId}::uuid AND id=${event.id}::uuid))
    LIMIT 1`;
  return rows.length > 0;
}

/** True when the abandoned checkout has since become an order. */
async function checkoutCompleted(tx: TenantTransaction, accountId: string, event: EventRow): Promise<boolean> {
  const token = typeof event.payload.checkout_token === 'string' ? event.payload.checkout_token : '';
  if (!token) return false;
  const rows = await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM commerce_events
      WHERE account_id=${accountId}::uuid AND source=${event.source} AND event<>'checkout_abandoned'
        AND payload->>'checkout_token'=${token}
    UNION ALL
    SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND source=${event.source} AND external_id=${token}
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * Whether the backup SMS of a message (v2.3-d) may still go: the same questions as before the message itself, asked again because hours can lie between.
 * The SMS asks its own consent, the block and the limits itself, but not the person's answer about marketing. A stopped series ends its backups at once (stopSeriesTx).
 */
export async function ruleBackupStopTx(tx: TenantTransaction, accountId: string, eventId: string, step: number, marketing: boolean): Promise<'source_gone' | 'source_stopped' | 'ordered' | null> {
  const [event] = await tx.$queryRaw<(EventRow & { resolved_at: Date | null })[]>`
    SELECT id,source,event,status,payload,contact_id,created_at,marketing_consent,created_contact_id,scheduled_for,now() AS clock,resolved_at FROM commerce_events
    WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid`;
  if (!event) return 'source_gone';
  const cart = event.event === 'checkout_abandoned';
  const [rule] = await tx.$queryRaw<{ followups: unknown }[]>`SELECT followups FROM commerce_event_rules
    WHERE account_id=${accountId}::uuid AND source=${event.source} AND event=${event.event} AND enabled AND sms_template_id IS NULL AND fallback_rule IS NOT NULL`;
  if (!rule || event.resolved_at || (marketing && event.marketing_consent === false) || (cart && event.source === 'woocommerce' && !wooCartEnabled())
    || (step > 1 && (!commerceFollowupsEnabled() || !parseFollowups(rule.followups)[step - 2]))
    || (marketing && event.contact_id && (await newestMarketingAnswerTx(tx, accountId, event.contact_id)) === false)) return 'source_stopped';
  return (cart && (await checkoutCompleted(tx, accountId, event))) || (marketing && (await orderedSince(tx, accountId, event))) ? 'ordered' : null;
}

/** An SMS that surely did not go out, as the event keeps it; the SMS settings show the exact reason. */
const SMS_SKIPS: Partial<Record<SmsReasonCode, CommerceEventReason>> = {
  no_consent: 'no_marketing_consent', opted_out: 'contact_opted_out', contact_blocked: 'contact_blocked', no_phone: 'sms_no_phone',
};
const smsRefusal = (code: SmsReasonCode | null): { status: 'skipped' | 'failed'; reason: CommerceEventReason } => {
  const skip = code ? SMS_SKIPS[code] : undefined;
  return skip ? { status: 'skipped', reason: skip } : { status: 'failed', reason: 'sms_refused' };
};
/** After "too many calls" the event tries again this often, then it counts as failed. */
const SMS_BUSY_TRIES = 5;
/** An SMS that could not go for so long after it was first due (hours, an untested template, a worker that stood still) is old news and is not sent. */
const SMS_MAX_WAIT_HOURS: Record<CommerceEventName, number> = { checkout_abandoned: 24, order_created: 48, order_paid: 48, order_fulfilled: 48, order_cancelled: 48 };

/** The rule's fields as SMS values: field N fills the Nth variable, STOP_LINK_FIELD is the person's own stop link. A field the store left empty is refused. */
async function sendRuleSms(accountId: string, eventId: string, key: string, plan: { event: EventRow; rule: { sms_template_id: string; variable_map: unknown }; contactId: string; variables: SmsVariable[] }) {
  const map = isVariableMap(plan.rule.variable_map) ? plan.rule.variable_map : {};
  const fields = plan.variables.map((v, i) => ({ name: v.name, field: map[String(i + 1)] }));
  const texts = fields.filter(({ field }) => field !== undefined && field !== STOP_LINK_FIELD);
  // Loaded only for a rule that sends by SMS.
  const { sendAutomatedSms } = await import('@/lib/sms/automated');
  return sendAutomatedSms({
    accountId, contactId: plan.contactId, templateId: plan.rule.sms_template_id, source: 'store_rule', sourceRef: eventId, key, onHold: 'drop',
    values: Object.fromEntries(texts.map(({ name, field }) => [name, String(plan.event.payload?.[field] ?? '').trim().slice(0, 1000)])),
    stopLinks: fields.filter(({ field }) => field === STOP_LINK_FIELD).map(({ name }) => name),
    // The buyer typed their own name at the checkout.
    customerValues: texts.filter(({ field }) => field.startsWith('customer_')).map(({ name }) => name),
  });
}

/**
 * Handler for COMMERCE_EVENT_JOB (payload { eventId, step? }; no step = 1). Runs
 * inside the job's tenant scope (withJobScope). Only a 'scheduled' event (or
 * reminder row, steps 2 and 3) is sent. A 'skipped' one is never sent, only settled
 * when an attempt had already claimed it. Everything else is a no-op, so a
 * redelivered job never sends twice.
 */
export async function handleCommerceEventJob(accountId: string, payload: Record<string, unknown>, jobId = 'direct'): Promise<void> {
  const eventId = typeof payload.eventId === 'string' && UUID.test(payload.eventId) ? payload.eventId : null;
  const step = payload.step === undefined ? 1 : payload.step;
  if (!eventId || (step !== 1 && step !== 2 && step !== 3)) throw new Error('Invalid commerce event job');
  const intentKey = step === 1 ? `commerce:${eventId}` : followupKey(eventId, step);
  const settle = async (status: CommerceEventStatus, reason: CommerceEventReason | null) => {
    await withTenant({ accountId, role: 'owner' }, (tx) => settleTx(tx, accountId, eventId, step, status, reason), getWorkerPrisma());
  };

  type Plan =
    | { kind: 'skip' | 'fail'; reason: CommerceEventReason }
    | { kind: 'settled'; status: CommerceEventStatus; reason: CommerceEventReason | null; accepted?: { event: EventRow; messageId: string | undefined } }
    | { kind: 'send'; event: EventRow; rule: RuleRow; contactPhone: string; configId: string; wabaId: string | null }
    | { kind: 'sms'; event: EventRow; rule: RuleRow & { sms_template_id: string }; contactId: string; variables: SmsVariable[]; lane: string | null; due: number | null }
    | { kind: 'noop' };
  const plan = await withTenant({ accountId, role: 'owner' }, async (tx): Promise<Plan> => {
    const [event] = await tx.$queryRaw<EventRow[]>`
      SELECT id,source,event,status,payload,contact_id,created_at,marketing_consent,created_contact_id,scheduled_for,now() AS clock FROM commerce_events
      WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND resolved_at IS NULL`;
    if (!event || (step > 1 && event.status !== 'sent')) return { kind: 'noop' };
    // An order message has no reminders, but a stop kept for it is a row here too.
    const rows = await followupRows(tx, accountId, eventId);
    const statusOf = (n: number) => (n === 1 ? event.status : rows.find((r) => r.step === n)?.status);
    const status = statusOf(step);
    if ((status !== 'scheduled' && status !== 'skipped') || (step === 3 && statusOf(2) !== 'sent')) return { kind: 'noop' };
    // A previous attempt already claimed the send (e.g. the worker crashed mid-send):
    // its intent decides the outcome, never a fresh plan that could mark it skipped.
    const [intent] = await tx.$queryRaw<{ status: string; message_id: string | null }[]>`
      SELECT status,result->>'whatsapp_message_id' AS message_id FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`}`;
    // An earlier attempt by SMS: its row knows more than the intent. 'queued' and, after an admin's "Send again", 'unclear' go on below.
    const [sms] = await tx.$queryRaw<{ status: string; reason: SmsReasonCode | null }[]>`
      SELECT status,reason_code AS reason FROM sms_messages WHERE account_id=${accountId}::uuid AND intent_key=${intentKey}`;
    if (sms?.status === 'accepted' || sms?.status === 'delivered') return { kind: 'settled', status: 'sent', reason: null };
    if (sms?.status === 'failed' || sms?.status === 'skipped') return status === 'skipped' ? { kind: 'noop' } : { kind: 'settled', ...smsRefusal(sms.reason) };
    if (intent?.status === 'accepted') return { kind: 'settled', status: 'sent', reason: null, ...(status === 'scheduled' ? { accepted: { event, messageId: intent.message_id ?? undefined } } : {}) };
    // Skipped: only a stop that arrived after a lost attempt had claimed the send leaves something to settle.
    if (status === 'skipped' && (!intent || intent.status === 'failed')) return { kind: 'noop' };
    if (intent?.status === 'failed' && !sms) return { kind: 'settled', status: 'failed', reason: 'provider_rejected' };
    if (intent && intent.status !== 'failed') return { kind: 'settled', status: 'scheduled', reason: 'outcome_unknown' };
    // An admin chose "Send again" for an unclear reminder, but the series was stopped meanwhile.
    const stop = stoppedWhileUnclear(rows, step);
    if (stop) return { kind: 'skip', reason: stop };
    // With its switch off, the order webhooks no longer say which cart became an order, so a queued cart reminder stops too.
    if ((step > 1 && !commerceFollowupsEnabled()) || (event.source === 'woocommerce' && event.event === 'checkout_abandoned' && !wooCartEnabled()))
      return { kind: 'skip', reason: 'disabled' };
    const [saved] = await tx.$queryRaw<RuleRow[]>`
      SELECT enabled,template_name,template_language,whatsapp_config_id,variable_map,delay_minutes,followups,sms_template_id,fallback_rule FROM commerce_event_rules
      WHERE account_id=${accountId}::uuid AND source=${event.source} AND event=${event.event}`;
    if (!saved?.enabled) return { kind: 'skip', reason: 'rule_disabled' };
    if (step > 1 && saved.sms_template_id) return { kind: 'skip', reason: 'rule_disabled' };
    // Ended, not kept: switched on again, nobody gets the notices of weeks ago.
    if (saved.sms_template_id && !smsCampaignsEnabled()) return { kind: 'skip', reason: 'disabled' };
    // The provider was too busy for the SMS and the rule sends by WhatsApp by now: the key belongs to the SMS, so neither goes out.
    if (sms && !saved.sms_template_id) return { kind: 'fail', reason: 'sms_refused' };
    const followup = step === 1 ? null : parseFollowups(saved.followups)[step - 2];
    if (followup === undefined) return { kind: 'skip', reason: 'rule_disabled' };
    const rule: RuleRow = { ...saved, ...followup };
    // Shopify's first message keeps its old rule (the same checkout only).
    if (event.event === 'checkout_abandoned' && ((await checkoutCompleted(tx, accountId, event))
      || ((step > 1 || event.source === 'woocommerce') && (await orderedSince(tx, accountId, event)))))
      return { kind: 'skip', reason: 'checkout_completed' };
    // The shopper was still at the checkout after this job was planned: wait the full delay from then. Each wait needs a
    // newer snapshot or a longer delay, so it cannot loop.
    const seenAt = event.payload?.cart_seen_at;
    if (step === 1 && typeof seenAt === 'number' && Number.isFinite(seenAt)) {
      const due = new Date(seenAt * 1000 + rule.delay_minutes * 60_000);
      if (due.getTime() > Date.now() + 60_000) {
        await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
          VALUES(${COMMERCE_EVENT_JOB},${accountId}::uuid,${JSON.stringify({ eventId })}::jsonb,${`commerce:${eventId}:seen:${seenAt}:${rule.delay_minutes}`},${due})
          ON CONFLICT(dedupe_key) DO NOTHING`;
        await tx.$executeRaw`UPDATE commerce_events SET scheduled_for=${due} WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid`;
        return { kind: 'noop' };
      }
    }
    const [contact] = event.contact_id ? await tx.$queryRaw<ContactRow[]>`
      SELECT id,phone,blocked_at,opted_out_at FROM contacts WHERE id=${event.contact_id}::uuid AND account_id=${accountId}::uuid` : [];
    if (!contact) return { kind: 'skip', reason: 'contact_missing' };
    const category = await ruleCategory(tx, accountId, rule);
    if (category === undefined) return { kind: 'fail', reason: 'template_not_found' };
    // Re-checked at send time with the record-time consent inputs: the contact may have
    // opted out or been blocked, or the template may have become MARKETING, during the delay.
    const refusal = consentRefusal({
      event: event.event, templateCategory: category, marketingConsent: event.marketing_consent,
      contact: { ...contact, createdNow: event.created_contact_id !== null && event.created_contact_id === contact.id },
    });
    if (refusal) return { kind: 'skip', reason: refusal };
    // The contact's newest answer from any order, checkout or the shop: a later no stops this one. Only here, not in
    // recordCommerceEvent, where this event's own answer is not stored yet. No answer at all keeps the rule above.
    if (isMarketingSend(event.event, category) && (await newestMarketingAnswerTx(tx, accountId, contact.id)) === false)
      return { kind: 'skip', reason: 'no_marketing_consent' };
    // A message that shows the checkout link is not sent without a whole one (Shopify leaves it out when the app may not see it).
    if (event.event === 'checkout_abandoned' && isVariableMap(rule.variable_map) && Object.values(rule.variable_map).includes('checkout_url')
      && !/^https?:\/\/[^\s/]+\S*$/i.test(String(event.payload?.checkout_url ?? ''))) return { kind: 'skip', reason: 'link_missing' };
    if (rule.sms_template_id) {
      // Changed after the rule was saved: any other kind goes without the SMS consent and at any hour.
      if (event.event === 'checkout_abandoned' && category !== 'MARKETING') return { kind: 'fail', reason: 'template_refused' };
      // scheduled_for moves with every wait, so a job that waited carries the first one. 'unclear' here: an admin just chose "Send again".
      const due = typeof payload.smsDue === 'number' ? payload.smsDue : event.scheduled_for?.getTime() ?? null;
      if (due !== null && sms?.status !== 'unclear' && event.clock.getTime() - due > SMS_MAX_WAIT_HOURS[event.event] * 3_600_000) return { kind: 'skip', reason: 'sms_too_late' };
      const [template] = await tx.$queryRaw<{ variables: SmsVariable[] }[]>`SELECT variables FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${rule.sms_template_id}::uuid`;
      return { kind: 'sms', event, rule: { ...rule, sms_template_id: rule.sms_template_id }, contactId: contact.id, variables: template?.variables ?? [],
        lane: category === 'MARKETING' ? smsLaneKey(accountId, 'promotional') : null, due };
    }
    let config;
    try {
      config = await getNumberConfig(tx, accountId, rule.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return { kind: 'fail', reason: 'number_unavailable' };
      throw error;
    }
    if (isNumberDisconnected(config)) return { kind: 'fail', reason: 'number_unavailable' };
    const digits = normalizePhone(contact.phone ?? '');
    if (!digits) return { kind: 'skip', reason: 'no_phone' };
    return { kind: 'send', event, rule, contactPhone: `+${digits}`, configId: config.id, wabaId: config.waba_id ?? null };
  }, getWorkerPrisma());

  if (plan.kind === 'noop') return;
  const backUp = (event: EventRow, contactId: string, outcome: WhatsAppOutcome, load: () => Promise<{ stored: unknown; category: string | null | undefined }>) =>
    backUpSend({ accountId, kind: 'store_rule', sourceKey: intentKey, sourceId: eventId, contactId }, outcome, async () => {
      const { stored, category } = await load();
      return { stored, marketing: ruleBackupIsMarketing(event.event, category), lookup: () => (v) => (v.type === 'field' ? String(event.payload?.[v.value] ?? '') : '') };
    });
  if (plan.kind === 'settled') {
    // The worker died between Meta's yes and the arming of the backup: armed now, which is harmless when it was armed already.
    const { event, messageId } = plan.accepted ?? {};
    if (event?.contact_id) await backUp(event, event.contact_id, { messageId }, () => withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [saved] = await tx.$queryRaw<RuleRow[]>`SELECT template_name,template_language,followups,fallback_rule FROM commerce_event_rules
        WHERE account_id=${accountId}::uuid AND source=${event.source} AND event=${event.event}`;
      const sent = { ...saved, ...(step > 1 ? parseFollowups(saved?.followups)[step - 2] : null) };
      return { stored: saved?.fallback_rule, category: saved && await templateCategory(tx, accountId, sent.template_name, sent.template_language) };
    }, getWorkerPrisma()));
    if (plan.status === 'sent') return settleSentAndQueueNext(accountId, eventId, step);
    await settle(plan.status, plan.reason);
    // Same as a first ambiguous attempt: the job fails and an admin reconciles.
    if (plan.reason === 'outcome_unknown') throw new UncertainDispatchError();
    return;
  }
  if (plan.kind === 'sms') {
    const outcome = await sendRuleSms(accountId, eventId, intentKey, plan).catch(async (error: unknown) => {
      if (error instanceof UncertainDispatchError) await settle('scheduled', 'outcome_unknown');
      throw error;
    });
    if (outcome.kind === 'sent') return settleSentAndQueueNext(accountId, eventId, step);
    if (outcome.kind === 'limit') return settle('skipped', 'marketing_limit');
    if (outcome.kind === 'refused') { const refusal = smsRefusal(outcome.reason); return settle(refusal.status, refusal.reason); }
    // Not allowed yet, or the provider is busy: this event comes back, with every check above.
    const tries = outcome.busy ? (typeof payload.smsTries === 'number' ? payload.smsTries : 0) + 1 : 0;
    if (tries >= SMS_BUSY_TRIES) return settle('failed', 'sms_refused');
    // Only a promotional SMS that waits for its hours takes a place in the lane by which sendSms spreads the morning.
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,lane_key)
        VALUES(${COMMERCE_EVENT_JOB},${accountId}::uuid,${JSON.stringify({ eventId, ...(plan.due !== null ? { smsDue: plan.due } : {}), ...(tries ? { smsTries: tries } : {}) })}::jsonb,
          ${`commerce:${eventId}:sms:${outcome.until.getTime()}:${jobId}`},${outcome.until},${outcome.busy ? null : plan.lane})
        ON CONFLICT(dedupe_key) DO NOTHING`;
      await tx.$executeRaw`UPDATE commerce_events SET scheduled_for=${outcome.until}
        WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND status='scheduled'`;
    }, getWorkerPrisma());
    return;
  }
  if (plan.kind !== 'send') return settle(plan.kind === 'skip' ? 'skipped' : 'failed', plan.reason);

  const { event, rule } = plan;
  const db = createAdminClient({ accountId, role: 'owner' });
  // Refusals Meta would never see are decided here, before an outbound intent exists,
  // so they are recorded as failures instead of ambiguous outcomes.
  const template = await resolveTemplateRow(db, accountId, rule.template_name, rule.template_language);
  if (!template.row) return settle('failed', 'template_not_found');
  try {
    if (templateSendRefusal(template.row, 'automation') || automationTemplateRefusal(template.row))
      return settle('failed', 'template_refused');
    assertTemplateOnNumber(template.row, { waba_id: plan.wabaId });
  } catch {
    return settle('failed', 'template_refused');
  }
  const { conversationId, contactId } = await resolveConversationByPhone(db, accountId, plan.contactPhone, null, { whatsappConfigId: plan.configId });
  // A notice about an order still goes to a chat in Spam; a reminder or a marketing template does not.
  const category = (template.row as { category?: string | null }).category;
  const orderNotice = !isMarketingSend(event.event, category);
  if (await botRepliesPaused(accountId, conversationId, orderNotice)) return settle('skipped', 'bot_paused');
  // Nor into a chat that waits to be deleted: the message would keep it alive. The chat takes no automated messages, as when paused.
  if (await withTenant({ accountId, role: 'owner' }, (tx) => chatBeingDeleted(tx, accountId, conversationId), getWorkerPrisma())) return settle('skipped', 'bot_paused');
  // ie-a: quiet hours and the weekly limit. A held message stays 'scheduled' with no intent; every check above runs again then.
  const guard = await checkSendGuard({ accountId, contactId, phone: plan.contactPhone, category, key: intentKey, source: 'store_rule' });
  if (guard.kind === 'hold') {
    const until = guard.until;
    // Named after this job, which may itself be the wake-up run early by a slow clock: its own key would queue nothing.
    const runAt = guardWakeAt(until);
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
        VALUES(${COMMERCE_EVENT_JOB},${accountId}::uuid,${JSON.stringify({ eventId, ...(step > 1 ? { step } : {}) })}::jsonb,${`commerce:${eventId}:${step}:guard:${until.getTime()}:${jobId}`},${runAt})
        ON CONFLICT(dedupe_key) DO NOTHING`;
      if (step === 1) await tx.$executeRaw`UPDATE commerce_events SET scheduled_for=${until}
        WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND status='scheduled'`;
    }, getWorkerPrisma());
    return;
  }
  if (guard.kind === 'skip') return settle('skipped', guard.reason);
  const userId = await resolveAuditUserId(db, accountId);

  const watched = watchSend(() => engineSendTemplate({
    accountId,
    userId,
    conversationId,
    contactId,
    templateName: rule.template_name,
    language: template.language,
    params: resolveTemplateVariables(rule.variable_map, event.payload ?? {}),
    bodyValuesOnly: true,
    ...(orderNotice ? { orderNotice: true as const } : {}),
  }));
  const rulesBackup = async () => ({ stored: rule.fallback_rule, category });
  try {
    const sent = await dispatchOnce(accountId, intentKey, watched.send);
    await backUp(event, contactId, { messageId: sent?.whatsapp_message_id }, rulesBackup);
  } catch (error) {
    await releaseUnsent(accountId, intentKey, error, watched.stopped());
    if (error instanceof UncertainDispatchError) {
      // Stays 'scheduled' with a reason the UI surfaces for reconciliation; never re-sent.
      await settle('scheduled', 'outcome_unknown');
      throw error;
    }
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      await backUp(event, contactId, { error }, rulesBackup);
      return settle('failed', 'provider_rejected');
    }
    if (isConsentSuppressed(error)) return settle('skipped', suppressedReason(error, 'contact_opted_out'));
    throw error;
  }
  await settleSentAndQueueNext(accountId, eventId, step);
}
