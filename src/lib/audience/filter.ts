// ============================================================
// Audience filter engine: one typed filter, compiled to a
// parameterized SQL condition over `contacts c`. The browser only
// ever sends this JSON shape; field names map to fixed columns and
// every value is a bound parameter.
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { BUTTON_LABEL_MAX, CAMPAIGN_BUTTON_OPS, CAMPAIGN_OUTCOMES, FORM_ANSWER_OPS, FORM_STATUS_OPS, FORM_WAIT_MAX_HOURS, isPaymentGroup, OUTCOME_STATUSES, PAYMENT_GROUPS, SMS_CAMPAIGN_OUTCOMES } from './outcomes';
import { audienceToolsEnabled } from './tools-flag';
import { maybeSentOnInstagram } from '@/lib/broadcasts/instagram-sent';
import { inPaymentGroup, paymentGroupsJitOff } from '@/lib/broadcasts/payment-groups';
import { campaignPaymentResultsEnabled } from '@/lib/broadcasts/payment-results-flag';
import { SEES_EVERY_CHAT_SQL } from '@/lib/inbox/inbox-scope';
import { DONE_SINCE_SKIP_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { requireFeature } from '@/lib/billing/entitlements';
import { STANDARD_WINDOW_MS } from '@/lib/instagram/window';
import { rfmSegmentsEnabled } from '@/lib/commerce/rfm-config';
import { RFM_GROUPS } from '@/lib/commerce/rfm-groups';
import { normaliseFormDefinition } from '@/lib/whatsapp/forms/definition';
import { formInputFields } from '@/lib/whatsapp/forms/flow-json';
import { formReportsEnabled } from '@/lib/whatsapp/forms/reports-flag';
import { FORM_CHOICE_FIELD_TYPES } from '@/lib/whatsapp/forms/types';

/** Boolean profile facts a segment can test; each maps to a fixed contact_channel_identities column. */
export const IG_SEGMENT_FACTS = ['follows_business', 'business_follows', 'is_verified'] as const;
const IG_FACT_COLUMNS = {
  follows_business: Prisma.sql`i.follows_business`,
  business_follows: Prisma.sql`i.business_follows`,
  is_verified: Prisma.sql`i.is_verified`,
};

/** The consents a segment can test; each maps to a fixed condition. */
const CONSENT_KINDS = ['whatsapp_opt_in', 'sms', 'privacy'] as const;
const CONSENT_GIVEN = {
  whatsapp_opt_in: Prisma.sql`(c.opted_out_at IS NULL AND c.opted_in_at IS NOT NULL)`,
  sms: Prisma.sql`(c.sms_opted_in_at IS NOT NULL AND c.sms_opted_out_at IS NULL)`,
  privacy: Prisma.sql`(c.privacy_consent_at IS NOT NULL)`,
};

const uuid = z.string().uuid();
const text = z.string().trim().max(1024);
/** A Meta object id (ad, lead form): digits only. */
const metaId = z.string().regex(/^\d{1,32}$/);

const condition = z.discriminatedUnion('field', [
  z.object({ field: z.literal('tags'), op: z.enum(['has_any', 'has_none']), tagIds: z.array(uuid).min(1).max(50) }).strict(),
  z.object({ field: z.literal('list'), op: z.enum(['in_any', 'in_none']), listIds: z.array(uuid).min(1).max(50) }).strict(),
  // Retargeting: how a contact fared in one earlier campaign, or whether they paid after it (backlog 347).
  z.object({ field: z.literal('campaign'), broadcastId: uuid, op: z.enum([...CAMPAIGN_OUTCOMES, ...PAYMENT_GROUPS]) }).strict(),
  z.object({
    field: z.literal('custom_field'),
    fieldId: uuid,
    op: z.enum(['is', 'is_not', 'contains', 'is_empty', 'is_not_empty']),
    value: text.optional(),
  }).strict(),
  z.object({
    field: z.enum(['name', 'email', 'company', 'phone']),
    op: z.enum(['contains', 'is_empty', 'is_not_empty']),
    value: text.optional(),
  }).strict(),
  z.object({ field: z.literal('created_at'), op: z.enum(['before', 'after']), value: z.string().date() }).strict(),
  z.object({ field: z.enum(['opted_out', 'blocked']), op: z.literal('is'), value: z.boolean() }).strict(),
  // v1.1-i: consent on record. whatsapp_opt_in: opted in and not opted out since; sms: the same for SMS; privacy: the website chat form.
  z.object({ field: z.literal('consent'), kind: z.enum(CONSENT_KINDS), op: z.enum(['given', 'not_given']) }).strict(),
  // Click-to-WhatsApp ads: contacts who started a conversation from these ads (empty = any ad).
  z.object({ field: z.literal('ad'), op: z.enum(['clicked_any', 'clicked_none']), adIds: z.array(metaId).max(50) }).strict(),
  // v1.3-j: contacts who wrote through these tracked chat links or QR codes (empty = any tracked link).
  z.object({ field: z.literal('chat_link'), op: z.enum(['came_any', 'came_none']), linkIds: z.array(uuid).max(50) }).strict(),
  // Meta lead ads: contacts matched to a lead from these forms (empty = any form).
  z.object({ field: z.literal('lead_form'), op: z.enum(['submitted_any', 'submitted_none']), formIds: z.array(metaId).max(50) }).strict(),
  // Phase 11: contacts with (or without) an Instagram identity. Never a broadcast channel: campaigns still need a phone.
  z.object({ field: z.literal('instagram'), op: z.enum(['has_identity', 'has_no_identity']) }).strict(),
  // Stage 3: the Instagram profile facts stored on the identity (a contact with no Instagram identity matches none of these).
  z.object({ field: z.literal('instagram_profile'), fact: z.enum(IG_SEGMENT_FACTS), op: z.enum(['is_true', 'is_false', 'is_unknown']) }).strict(),
  z.object({ field: z.literal('instagram_followers'), op: z.enum(['at_least', 'at_most']), value: z.number().int().min(0).max(2_000_000_000) }).strict(),
  // In the 24-hour window: an Instagram conversation where the customer wrote within 24 hours. closed: has one, none in window.
  z.object({ field: z.literal('instagram_window'), op: z.enum(['open', 'closed']) }).strict(),
  // Stage 5: reachable on WhatsApp (the contact has a number; Instagram-only contacts have none).
  z.object({ field: z.literal('whatsapp'), op: z.enum(['has_number', 'has_no_number']) }).strict(),
  // Stage 5: the Instagram subscription. subscribed: an Instagram identity and no Instagram opt-out;
  // unsubscribed: opted out on Instagram (contacts.instagram_opted_out_at).
  z.object({ field: z.literal('instagram_subscription'), op: z.enum(['subscribed', 'unsubscribed']) }).strict(),
  // Store plan Phase 8, batch 6: what the contact bought from the shop. Counted orders are paid and not cancelled or expired.
  // shop_orders: how many; shop_spend: net of refunds, in the store currency's minor units; shop_order_date: the first or last order's day.
  z.object({ field: z.literal('shop_orders'), op: z.enum(['at_least', 'at_most']), value: z.number().int().min(0).max(1_000_000) }).strict(),
  z.object({ field: z.literal('shop_spend'), op: z.enum(['at_least', 'at_most']), value: z.number().int().min(0).max(100_000_000_000) }).strict(),
  z.object({ field: z.literal('shop_order_date'), which: z.enum(['first', 'last']), op: z.enum(['before', 'after']), value: z.string().date() }).strict(),
  // A product or a category (exactly one of the two; a free gift does not count as bought).
  z.object({ field: z.literal('shop_bought'), op: z.enum(['bought', 'not_bought']), productId: uuid.optional(), categoryId: uuid.optional() }).strict(),
  // v1.4-i: the automatic best-customer groups (RFM_SEGMENTS_ENABLED), as last scored by lib/commerce/rfm.
  z.object({ field: z.literal('shop_rfm'), op: z.enum(['in_any', 'in_none']), groups: z.array(z.enum(RFM_GROUPS)).min(1).max(RFM_GROUPS.length) }).strict(),
  // v3.1-b (AUDIENCE_TOOLS_ENABLED): tapped the reply button with this label on a campaign's message (exact label).
  z.object({ field: z.literal('campaign_button'), broadcastId: uuid, button: z.string().trim().min(1).max(BUTTON_LABEL_MAX), op: z.enum(CAMPAIGN_BUTTON_OPS) }).strict(),
  // v3.1-b: chose this option of a choice question in a WhatsApp form (never free text).
  z.object({ field: z.literal('form_answer'), formId: uuid, questionId: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    optionId: z.string().regex(/^[A-Za-z0-9_]{1,40}$/), op: z.enum(FORM_ANSWER_OPS) }).strict(),
  // Backlog 180: completed a WhatsApp form, or did not within waitHours of getting it.
  z.object({ field: z.literal('form_status'), formId: uuid, op: z.enum(FORM_STATUS_OPS), waitHours: z.number().int().min(24).max(FORM_WAIT_MAX_HOURS).multipleOf(24).optional() }).strict(),
]).superRefine((c, ctx) => {
  if (c.field === 'form_status' && (c.op === 'not_completed') !== (c.waitHours !== undefined))
    ctx.addIssue({ code: 'custom', message: 'Only "did not complete" has a waiting time, and it needs one' });
  if (c.field === 'shop_bought' && (c.productId === undefined) === (c.categoryId === undefined))
    ctx.addIssue({ code: 'custom', message: 'Pick a product or a category' });
  const needsValue = ['is', 'is_not', 'contains'].includes(c.op) && c.field !== 'opted_out' && c.field !== 'blocked';
  if (needsValue && !('value' in c && typeof c.value === 'string' && c.value.length > 0))
    ctx.addIssue({ code: 'custom', message: 'This condition needs a value' });
});

/** How the conditions combine: every one (the default, and every filter saved before Stage 5) or any one. */
export const AUDIENCE_MATCH_MODES = ['all', 'any'] as const;
export type AudienceMatch = (typeof AUDIENCE_MATCH_MODES)[number];

/** The conditions must all match (AND), or with `match: 'any'` at least one (OR). */
export const audienceFilterSchema = z.object({
  conditions: z.array(condition).min(1).max(20),
  match: z.enum(AUDIENCE_MATCH_MODES).optional(),
}).strict();
export type AudienceFilter = z.infer<typeof audienceFilterSchema>;
export type AudienceCondition = AudienceFilter['conditions'][number];

/**
 * The ids themselves, not a subquery (v3.2-e): so the planner knows how many rows a tag or list has. Behind a subquery it
 * guesses "many", and reads nearly every contact to find the few of a small list.
 * Only for "has any" and "in any". Turned round (has none, in none), a tag or list filled since the last ANALYZE looks empty to
 * the planner, which then reads all its rows again for every contact (over 30 s for 20,000 of them): those keep the subquery.
 */
const isOneOf = (values: string[]) => Prisma.sql`= ANY(${values}::uuid[])`;
const ids = (values: string[]) =>
  Prisma.sql`SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(values)}::jsonb)`;
/** Meta ids are text (digits), not uuids. */
const textIds = (values: string[]) =>
  Prisma.sql`SELECT value FROM jsonb_array_elements_text(${JSON.stringify(values)}::jsonb)`;
const like = (value: string) => `%${value.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const COLUMNS = { name: Prisma.sql`c.name`, email: Prisma.sql`c.email`, company: Prisma.sql`c.company`, phone: Prisma.sql`c.phone` };

/** The shop orders a contact's figures count: paid and still standing. */
const countedOrders = (accountId: string) =>
  Prisma.sql`o.account_id=${accountId}::uuid AND o.contact_id=c.id AND o.paid_at IS NOT NULL AND o.status NOT IN ('cancelled','expired')`;

function compileCondition(accountId: string, c: AudienceCondition, contactId?: string): Prisma.Sql {
  switch (c.field) {
    case 'tags': {
      const tagged = Prisma.sql`EXISTS(SELECT 1 FROM contact_tags t WHERE t.account_id=${accountId}::uuid AND t.contact_id=c.id AND t.tag_id ${c.op === 'has_any' ? isOneOf(c.tagIds) : Prisma.sql`IN (${ids(c.tagIds)})`})`;
      return c.op === 'has_any' ? tagged : Prisma.sql`NOT ${tagged}`;
    }
    case 'list': {
      const member = Prisma.sql`EXISTS(SELECT 1 FROM contact_list_members m WHERE m.account_id=${accountId}::uuid AND m.contact_id=c.id AND m.list_id ${c.op === 'in_any' ? isOneOf(c.listIds) : Prisma.sql`IN (${ids(c.listIds)})`})`;
      if (c.op === 'in_any') return member;
      // A frozen segment still being copied, or whose copy failed (v3.1-b), has no members yet: match nobody, or in_none would match every contact.
      const unready = Prisma.sql`EXISTS(SELECT 1 FROM contact_lists l WHERE l.account_id=${accountId}::uuid AND l.id IN (${ids(c.listIds)}) AND l.freeze_state IS NOT NULL)`;
      return Prisma.sql`(NOT ${unready} AND NOT ${member})`;
    }
    case 'campaign': {
      // Switched off: match nobody, so an audience never widens.
      if (isPaymentGroup(c.op)) return campaignPaymentResultsEnabled() ? inPaymentGroup(accountId, c.broadcastId, c.op) : Prisma.sql`FALSE`;
      // Somebody skipped because they paid (backlog 347) or completed the form (180) is stored as failed, but is no failure to follow up: not in
      // "failed", nor in "not received" (the negation, so there they count as reached).
      const doneSince = c.op === 'failed' ? Prisma.sql` AND COALESCE(r.error_code, 0) <> ALL(${[...DONE_SINCE_SKIP_CODES]}::int[])`
        : c.op === 'not_received' ? Prisma.sql` OR (r.status='failed' AND r.error_code = ANY(${[...DONE_SINCE_SKIP_CODES]}::int[]))` : Prisma.empty;
      const outcome = Prisma.sql`EXISTS(SELECT 1 FROM broadcast_recipients r WHERE r.account_id=${accountId}::uuid AND r.contact_id=c.id
        AND r.broadcast_id=${c.broadcastId}::uuid AND (r.status IN (${Prisma.join([...OUTCOME_STATUSES[c.op]])})${doneSince})${c.op === 'clicked' ? Prisma.sql` AND r.clicked_at IS NOT NULL` : Prisma.empty})`;
      // A deleted campaign must match nobody, or "did not receive X" would match every contact.
      const exists = Prisma.sql`EXISTS(SELECT 1 FROM broadcasts b WHERE b.account_id=${accountId}::uuid AND b.id=${c.broadcastId}::uuid)`;
      if (c.op !== 'failed' && c.op !== 'not_received') return outcome;
      // Instagram only: whoever may have got the message is in neither (an unclear send, or one a stopped worker did not note).
      const unclear = maybeSentOnInstagram(accountId, c.broadcastId, contactId);
      return c.op === 'not_received' ? Prisma.sql`(${exists} AND NOT ${outcome} AND NOT ${unclear})` : Prisma.sql`(${outcome} AND NOT ${unclear})`;
    }
    case 'custom_field': {
      const value = Prisma.sql`(SELECT v.value FROM contact_custom_values v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id AND v.custom_field_id=${c.fieldId}::uuid)`;
      if (c.op === 'is') return Prisma.sql`${value} = ${c.value}`;
      if (c.op === 'is_not') return Prisma.sql`${value} IS DISTINCT FROM ${c.value}`;
      if (c.op === 'contains') return Prisma.sql`${value} ILIKE ${like(c.value!)}`;
      return c.op === 'is_empty' ? Prisma.sql`COALESCE(${value},'') = ''` : Prisma.sql`COALESCE(${value},'') <> ''`;
    }
    case 'name':
    case 'email':
    case 'company':
    case 'phone': {
      const column = COLUMNS[c.field];
      if (c.op === 'contains') return Prisma.sql`${column} ILIKE ${like(c.value!)}`;
      return c.op === 'is_empty' ? Prisma.sql`COALESCE(${column},'') = ''` : Prisma.sql`COALESCE(${column},'') <> ''`;
    }
    case 'created_at':
      return c.op === 'before'
        ? Prisma.sql`c.created_at < ${c.value}::date`
        : Prisma.sql`c.created_at >= (${c.value}::date + 1)`;
    case 'opted_out':
      return c.value ? Prisma.sql`c.opted_out_at IS NOT NULL` : Prisma.sql`c.opted_out_at IS NULL`;
    case 'blocked':
      return c.value ? Prisma.sql`c.blocked_at IS NOT NULL` : Prisma.sql`c.blocked_at IS NULL`;
    case 'consent':
      return c.op === 'given' ? CONSENT_GIVEN[c.kind] : Prisma.sql`NOT ${CONSENT_GIVEN[c.kind]}`;
    case 'ad': {
      // A stored click-to-WhatsApp referral from an ad; an empty list means any ad.
      const only = c.adIds.length ? Prisma.sql` AND r.source_id IN (${textIds(c.adIds)})` : Prisma.empty;
      const clicked = Prisma.sql`EXISTS(SELECT 1 FROM ad_referrals r WHERE r.account_id=${accountId}::uuid AND r.contact_id=c.id
        AND r.source_type='ad'${only})`;
      return c.op === 'clicked_any' ? clicked : Prisma.sql`NOT ${clicked}`;
    }
    case 'chat_link': {
      const only = c.linkIds.length ? Prisma.sql` AND a.link_id IN (${ids(c.linkIds)})` : Prisma.empty;
      const came = Prisma.sql`EXISTS(SELECT 1 FROM chat_link_attributions a WHERE a.account_id=${accountId}::uuid AND a.contact_id=c.id${only})`;
      return c.op === 'came_any' ? came : Prisma.sql`NOT ${came}`;
    }
    case 'lead_form': {
      // A Meta lead matched to this contact; an empty list means any form.
      const only = c.formIds.length ? Prisma.sql` AND l.form_id IN (${textIds(c.formIds)})` : Prisma.empty;
      const submitted = Prisma.sql`EXISTS(SELECT 1 FROM meta_leads l WHERE l.account_id=${accountId}::uuid AND l.contact_id=c.id${only})`;
      return c.op === 'submitted_any' ? submitted : Prisma.sql`NOT ${submitted}`;
    }
    case 'instagram': {
      const identity = Prisma.sql`EXISTS(SELECT 1 FROM contact_channel_identities i WHERE i.account_id=${accountId}::uuid AND i.contact_id=c.id
        AND i.channel='instagram')`;
      return c.op === 'has_identity' ? identity : Prisma.sql`NOT ${identity}`;
    }
    case 'instagram_profile': {
      const test = c.op === 'is_true' ? Prisma.sql`${IG_FACT_COLUMNS[c.fact]} IS TRUE`
        : c.op === 'is_false' ? Prisma.sql`${IG_FACT_COLUMNS[c.fact]} IS FALSE` : Prisma.sql`${IG_FACT_COLUMNS[c.fact]} IS NULL`;
      return Prisma.sql`EXISTS(SELECT 1 FROM contact_channel_identities i WHERE i.account_id=${accountId}::uuid AND i.contact_id=c.id
        AND i.channel='instagram' AND ${test})`;
    }
    case 'instagram_followers':
      return Prisma.sql`EXISTS(SELECT 1 FROM contact_channel_identities i WHERE i.account_id=${accountId}::uuid AND i.contact_id=c.id
        AND i.channel='instagram' AND i.ig_follower_count ${c.op === 'at_least' ? Prisma.sql`>=` : Prisma.sql`<=`} ${c.value})`;
    case 'instagram_window': {
      const conversation = Prisma.sql`SELECT 1 FROM conversations v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id AND v.channel='instagram'`;
      const open = Prisma.sql`EXISTS(${conversation} AND EXISTS(SELECT 1 FROM messages m WHERE m.account_id=v.account_id AND m.conversation_id=v.id
        AND m.sender_type='customer' AND m.created_at > now() - make_interval(secs => ${STANDARD_WINDOW_MS / 1000})))`;
      return c.op === 'open' ? open : Prisma.sql`(EXISTS(${conversation}) AND NOT ${open})`;
    }
    case 'whatsapp':
      return c.op === 'has_number' ? Prisma.sql`COALESCE(c.phone,'') <> ''` : Prisma.sql`COALESCE(c.phone,'') = ''`;
    case 'shop_orders':
      return Prisma.sql`(SELECT count(*) FROM orders o WHERE ${countedOrders(accountId)}) ${c.op === 'at_least' ? Prisma.sql`>=` : Prisma.sql`<=`} ${c.value}`;
    case 'shop_spend':
      return Prisma.sql`COALESCE((SELECT sum(GREATEST(COALESCE(o.total_minor, o.subtotal_minor) - o.amount_refunded_minor, 0)) FROM orders o
        WHERE ${countedOrders(accountId)}), 0) ${c.op === 'at_least' ? Prisma.sql`>=` : Prisma.sql`<=`} ${c.value}`;
    case 'shop_order_date': {
      const edge = Prisma.sql`(SELECT ${c.which === 'first' ? Prisma.sql`min(o.created_at)` : Prisma.sql`max(o.created_at)`} FROM orders o WHERE ${countedOrders(accountId)})`;
      return c.op === 'before' ? Prisma.sql`${edge} < ${c.value}::date` : Prisma.sql`${edge} >= (${c.value}::date + 1)`;
    }
    case 'shop_bought': {
      const target = c.productId ? Prisma.sql`p.id=${c.productId}::uuid` : Prisma.sql`p.category_id=${c.categoryId}::uuid`;
      const bought = Prisma.sql`EXISTS(SELECT 1 FROM orders o JOIN order_items i ON i.account_id=o.account_id AND i.order_id=o.id AND NOT i.is_gift
        JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
        JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
        WHERE ${countedOrders(accountId)} AND ${target})`;
      return c.op === 'bought' ? bought : Prisma.sql`NOT ${bought}`;
    }
    case 'shop_rfm': {
      // Switched off, the groups are out of date: match nobody, for in_none too, so an audience never widens.
      if (!rfmSegmentsEnabled()) return Prisma.sql`FALSE`;
      const base = c.groups.filter((g) => g !== 'big_spenders');
      const tests = [
        ...(base.length ? [Prisma.sql`s.segment IN (${Prisma.join(base)})`] : []),
        ...(c.groups.includes('big_spenders') ? [Prisma.sql`s.big_spender`] : []),
      ];
      const member = Prisma.sql`EXISTS(SELECT 1 FROM contact_purchase_stats s WHERE s.account_id=${accountId}::uuid AND s.contact_id=c.id
        AND (${Prisma.join(tests, ' OR ')}))`;
      // Before the first nightly run (and after the groups are cleared) nobody has a row, so in_none would match every contact.
      const scored = Prisma.sql`EXISTS(SELECT 1 FROM commerce_rfm_state x WHERE x.account_id=${accountId}::uuid)`;
      return c.op === 'in_any' ? Prisma.sql`(${scored} AND ${member})` : Prisma.sql`(${scored} AND NOT ${member})`;
    }
    case 'instagram_subscription': {
      if (c.op === 'unsubscribed') return Prisma.sql`c.instagram_opted_out_at IS NOT NULL`;
      return Prisma.sql`(c.instagram_opted_out_at IS NULL AND EXISTS(SELECT 1 FROM contact_channel_identities i
        WHERE i.account_id=${accountId}::uuid AND i.contact_id=c.id AND i.channel='instagram'))`;
    }
    case 'campaign_button': {
      // Switched off: match nobody, so an audience never widens.
      if (!audienceToolsEnabled()) return Prisma.sql`FALSE`;
      // The campaign message in the chat (p) carries the recipient's Meta message id; the tap (m) replies to it.
      // The conditions on m repeat the partial index messages_button_reply_idx; a tap always has a reply id (a shared
      // address or a sent form is 'interactive' too, without one).
      return Prisma.sql`EXISTS(SELECT 1 FROM broadcast_recipients r
        JOIN messages p ON p.account_id=r.account_id AND p.message_id=r.whatsapp_message_id
        JOIN messages m ON m.account_id=p.account_id AND m.reply_to_message_id=p.id
        WHERE r.account_id=${accountId}::uuid AND r.contact_id=c.id AND r.broadcast_id=${c.broadcastId}::uuid AND r.whatsapp_message_id IS NOT NULL
        AND m.reply_to_message_id IS NOT NULL AND m.sender_type='customer' AND m.content_type='interactive'
        AND m.interactive_reply_id IS NOT NULL AND m.content_text=${c.button})`;
    }
    case 'form_answer': {
      if (!audienceToolsEnabled()) return Prisma.sql`FALSE`;
      // Only through the workspace's own form. Containment covers one option id (a string) and a checkbox list (an array).
      return Prisma.sql`EXISTS(SELECT 1 FROM whatsapp_form_responses fr JOIN whatsapp_forms f ON f.account_id=fr.account_id AND f.id=fr.form_id
        WHERE fr.account_id=${accountId}::uuid AND fr.contact_id=c.id AND fr.form_id=${c.formId}::uuid
        AND (fr.response -> ${c.questionId}::text) @> to_jsonb(${c.optionId}::text))`;
    }
    case 'form_status': {
      // Switched off: match nobody, so an audience never widens.
      if (!formReportsEnabled()) return Prisma.sql`FALSE`;
      // EXISTS with IS TRUE around it: never a join, which without table statistics compared every contact with every send (minutes). The
      // planner reads the sends as one set, or looks each contact up by index when that set is too big for memory (over about 200,000
      // people, where IN read the whole set again for each contact). For one contact (contactInSegment) only their own rows are read.
      const session = (what: Prisma.Sql) => Prisma.sql`EXISTS(SELECT 1 FROM whatsapp_form_sessions s WHERE s.account_id=${accountId}::uuid AND s.form_id=${c.formId}::uuid
        AND s.contact_id=c.id${contactId ? Prisma.sql` AND s.contact_id=${contactId}::uuid` : Prisma.empty} AND ${what})`;
      if (c.op === 'completed') return Prisma.sql`(${session(Prisma.sql`s.completed_at IS NOT NULL`)}) IS TRUE`;
      const waited = Prisma.sql`now() - make_interval(hours => ${c.waitHours}::int)`;
      // Got it long enough ago (accepted by WhatsApp, not held by Meta and not reported as failed, in the chat or on the campaign's person, who stays when
      // the chat is deleted), never completed one, and got none since: a person who was just sent it again is left alone, also when it is
      // not known whether that one went out.
      return Prisma.sql`(NOT ${session(Prisma.sql`(s.completed_at IS NOT NULL OR GREATEST(s.created_at, s.sent_at) > ${waited})`)}
        AND ${session(Prisma.sql`s.sent_at <= ${waited} AND (
          EXISTS(SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.message_id=s.whatsapp_message_id AND m.status='failed')
          OR EXISTS(SELECT 1 FROM broadcast_recipients r WHERE r.account_id=${accountId}::uuid AND r.whatsapp_message_id=s.whatsapp_message_id AND (r.status='failed' OR r.held_at IS NOT NULL))) IS NOT TRUE`)}) IS TRUE`;
    }
  }
}

/**
 * A WHERE condition over `contacts c`, always scoped to the account. With
 * `match: 'any'` the conditions are one parenthesised OR group, still inside
 * the account scope; a filter without conditions matches every contact.
 * `archived` (A07, 152): contacts somebody archived are left out unless the caller asks for them, so an audience that forgets
 * to say is on the safe side. `contactId`: the query is about this one contact only (a shortcut; the caller still names the contact). It does not ask CONTACT_ARCHIVE_ENABLED; the table does (shownArchived).
 */
export function compileAudienceFilter(accountId: string, filter: AudienceFilter, archived: 'hide' | 'only' | 'any' = 'hide', contactId?: string): Prisma.Sql {
  const account = Prisma.sql`c.account_id=${accountId}::uuid`;
  const scope = archived === 'any' ? account : Prisma.sql`${account} AND c.archived_at IS ${archived === 'only' ? Prisma.sql`NOT NULL` : Prisma.sql`NULL`}`;
  const conditions = filter.conditions.map((c) => compileCondition(accountId, c, contactId));
  if (filter.match === 'any' && conditions.length > 1)
    return Prisma.sql`${scope} AND (${Prisma.join(conditions.map((c) => Prisma.sql`(${c})`), ' OR ')})`;
  return Prisma.join([scope, ...conditions], ' AND ');
}

/** Throws when the filter uses the best-customer groups (v1.4-i) while they are switched off or not yet calculated here. */
export async function assertRfmGroupsReady(tx: TenantTransaction, accountId: string, filter: AudienceFilter): Promise<void> {
  if (!filter.conditions.some((c) => c.field === 'shop_rfm')) return;
  if (!rfmSegmentsEnabled()) throw new AudienceFilterError('Best-customer groups are switched off');
  const scored = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM commerce_rfm_state WHERE account_id=${accountId}::uuid`);
  if (!scored.length) throw new AudienceFilterError('Best-customer groups have not been calculated yet');
}

/** Throws when the filter uses a v3.1-b condition (campaign button, form answer) while the audience tools are switched off. */
export function assertAudienceToolsReady(filter: AudienceFilter): void {
  if (!audienceToolsEnabled() && filter.conditions.some((c) => c.field === 'campaign_button' || c.field === 'form_answer'))
    throw new AudienceFilterError('Audience tools are switched off');
}

/** Throws when the filter uses "WhatsApp form" (backlog 180) while the form reports are switched off. */
export function assertFormReportsReady(filter: AudienceFilter): void {
  if (!formReportsEnabled() && filter.conditions.some((c) => c.field === 'form_status'))
    throw new AudienceFilterError('Form reports are switched off');
}

/** Shown to a member who may see only some chats, for "WhatsApp form" (backlog 180). */
export const FORM_STATUS_LIMITED_MESSAGE = 'Only members who can see every chat can use the condition "WhatsApp form"';

/**
 * Backlog 180: the member of this transaction may see only some chats and the filter says who got or completed a form. That covers the whole
 * workspace, so its numbers and people would tell them about chats they may not see. The worker, without a member, sees everything.
 */
export async function formStatusHidden(tx: TenantTransaction, filter: AudienceFilter): Promise<boolean> {
  if (!filter.conditions.some((c) => c.field === 'form_status')) return false;
  const [row] = await tx.$queryRaw<{ everything: boolean }[]>(Prisma.sql`SELECT ${Prisma.raw(SEES_EVERY_CHAT_SQL)} AS everything`);
  return row?.everything !== true;
}

/** Throws when formStatusHidden. */
export async function assertFormStatusVisible(tx: TenantTransaction, filter: AudienceFilter): Promise<void> {
  if (await formStatusHidden(tx, filter)) throw new FormStatusLimitedError(FORM_STATUS_LIMITED_MESSAGE);
}

/** Throws when the filter uses a payment group of a campaign (backlog 347) while they are switched off. */
export function assertPaymentGroupsReady(filter: AudienceFilter): void {
  if (!campaignPaymentResultsEnabled() && filter.conditions.some((c) => c.field === 'campaign' && isPaymentGroup(c.op)))
    throw new AudienceFilterError('Campaign payment results are switched off');
}

/** Shown to a viewer for a segment with a payment group. */
export const PAYMENT_GROUP_VIEWER_MESSAGE = 'Only agents and above can see this segment';

/** The caller is a viewer and the filter has a payment group (backlog 347): row-level security hides orders and payments from viewers, so the result would be wrong. */
export function paymentGroupsHidden(role: TenantContext['role'], filter: AudienceFilter): boolean {
  return role === 'viewer' && campaignPaymentResultsEnabled() && filter.conditions.some((c) => c.field === 'campaign' && isPaymentGroup(c.op));
}

/** Throws when paymentGroupsHidden. */
export function assertPaymentGroupsVisible(role: TenantContext['role'], filter: AudienceFilter): void {
  if (paymentGroupsHidden(role, filter)) throw new AudienceFilterError(PAYMENT_GROUP_VIEWER_MESSAGE);
}

/** Before a query with this filter: payment groups (backlog 347) are planned without JIT. Also done for every saved segment as it is loaded. */
export async function planPaymentGroups(tx: TenantTransaction, filter: AudienceFilter): Promise<void> {
  if (filter.conditions.some((c) => c.field === 'campaign' && isPaymentGroup(c.op))) await paymentGroupsJitOff(tx);
}

/** Throws when the filter names a list a frozen segment is still being copied into, or whose copy failed (v3.1-b): its members are not known. */
export async function assertListsReady(tx: TenantTransaction, accountId: string, filter: AudienceFilter): Promise<void> {
  const listIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'list' ? c.listIds : [])))];
  if (!listIds.length) return;
  const unready = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM contact_lists
    WHERE account_id=${accountId}::uuid AND id IN (${ids(listIds)}) AND freeze_state IS NOT NULL LIMIT 1`);
  if (unready.length) throw new AudienceFilterError(LIST_NOT_READY);
}

/** A form-answer condition must name one of this workspace's own forms, a choice question in it and one of its options. */
async function assertFormAnswers(tx: TenantTransaction, accountId: string, filter: AudienceFilter): Promise<void> {
  const answers = filter.conditions.flatMap((c) => (c.field === 'form_answer' ? [c] : []));
  if (!answers.length) return;
  const formIds = [...new Set(answers.map((c) => c.formId))];
  const forms = new Map((await tx.$queryRaw<{ id: string; definition: unknown }[]>(Prisma.sql`SELECT id::text, definition FROM whatsapp_forms
    WHERE account_id=${accountId}::uuid AND id IN (${ids(formIds)}) AND system_kind IS NULL`)).map((form) => [form.id, form.definition]));
  for (const c of answers) {
    // An id in capital letters is the same uuid.
    const definition = forms.get(c.formId.toLowerCase());
    if (definition === undefined) throw new AudienceFilterError('Some forms in this filter are unavailable in this workspace');
    const question = formInputFields(normaliseFormDefinition(definition)).find((field) => field.id === c.questionId);
    if (!question || !FORM_CHOICE_FIELD_TYPES.includes(question.type) || !question.options?.some((option) => option.id === c.optionId))
      throw new AudienceFilterError('A form question or answer in this filter is no longer available');
  }
}

/** Tags, lists, campaigns and custom fields named by the filter must belong to the account. */
export async function assertFilterReferences(tx: TenantTransaction, accountId: string, filter: AudienceFilter): Promise<void> {
  await assertRfmGroupsReady(tx, accountId, filter);
  assertAudienceToolsReady(filter);
  assertPaymentGroupsReady(filter);
  assertFormReportsReady(filter);
  await planPaymentGroups(tx, filter);
  const tagIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'tags' ? c.tagIds : [])))];
  const listIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'list' ? c.listIds : [])))];
  const fieldIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'custom_field' ? [c.fieldId] : [])))];
  const broadcastIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'campaign' || c.field === 'campaign_button' ? [c.broadcastId] : [])))];
  // Ad and lead-form conditions are retargeting too; their ids are Meta ids, not rows, so nothing is looked up.
  if (broadcastIds.length || filter.conditions.some((c) => c.field === 'ad' || c.field === 'lead_form' || c.field === 'form_answer' || c.field === 'form_status'))
    await requireFeature(tx, accountId, 'retargeting');
  if (broadcastIds.length) {
    const found = await tx.$queryRaw<{ id: string; channel: string }[]>(Prisma.sql`SELECT id::text AS id, channel FROM broadcasts WHERE account_id=${accountId}::uuid AND id IN (${ids(broadcastIds)})`);
    if (found.length !== broadcastIds.length) throw new AudienceFilterError('Some campaigns in this filter are unavailable in this workspace');
    const sms = new Set(found.filter((row) => row.channel === 'sms').map((row) => row.id));
    if (filter.conditions.some((c) => (c.field === 'campaign' && sms.has(c.broadcastId.toLowerCase()) && !(SMS_CAMPAIGN_OUTCOMES as readonly string[]).includes(c.op))
      || (c.field === 'campaign_button' && sms.has(c.broadcastId.toLowerCase()))))
      throw new AudienceFilterError('An SMS campaign only knows who received it, who has it delivered and who failed; choose one of these results');
  }
  const paymentIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'campaign' && isPaymentGroup(c.op) ? [c.broadcastId] : [])))];
  if (paymentIds.length) {
    const instagram = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM broadcasts
      WHERE account_id=${accountId}::uuid AND id IN (${ids(paymentIds)}) AND channel='instagram' LIMIT 1`);
    if (instagram.length) throw new AudienceFilterError('Payment results are available for WhatsApp campaigns only');
  }
  await assertFormAnswers(tx, accountId, filter);
  const formIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'form_status' ? [c.formId.toLowerCase()] : [])))];
  if (formIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM whatsapp_forms WHERE account_id=${accountId}::uuid AND id IN (${ids(formIds)}) AND system_kind IS NULL`);
    if (found.length !== formIds.length) throw new AudienceFilterError('Some forms in this filter are unavailable in this workspace');
  }
  const productIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'shop_bought' && c.productId ? [c.productId] : [])))];
  const categoryIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'shop_bought' && c.categoryId ? [c.categoryId] : [])))];
  if (productIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM shop_products WHERE account_id=${accountId}::uuid AND id IN (${ids(productIds)})`);
    if (found.length !== productIds.length) throw new AudienceFilterError('Some products in this filter are unavailable in this workspace');
  }
  if (categoryIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM shop_categories WHERE account_id=${accountId}::uuid AND id IN (${ids(categoryIds)})`);
    if (found.length !== categoryIds.length) throw new AudienceFilterError('Some categories in this filter are unavailable in this workspace');
  }
  if (listIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM contact_lists WHERE account_id=${accountId}::uuid AND id IN (${ids(listIds)})`);
    if (found.length !== listIds.length) throw new AudienceFilterError('Some lists in this filter are unavailable in this workspace');
    await assertListsReady(tx, accountId, filter);
  }
  const linkIds = [...new Set(filter.conditions.flatMap((c) => (c.field === 'chat_link' ? c.linkIds : [])))];
  if (linkIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM chat_links WHERE account_id=${accountId}::uuid AND web_url IS NULL AND id IN (${ids(linkIds)})`);
    if (found.length !== linkIds.length) throw new AudienceFilterError('Some chat links in this filter are unavailable in this workspace');
  }
  if (tagIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM tags WHERE account_id=${accountId}::uuid AND id IN (${ids(tagIds)})`);
    if (found.length !== tagIds.length) throw new AudienceFilterError('Some tags in this filter are unavailable in this workspace');
  }
  if (fieldIds.length) {
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM custom_fields WHERE account_id=${accountId}::uuid AND id IN (${ids(fieldIds)})`);
    if (found.length !== fieldIds.length) throw new AudienceFilterError('Some custom fields in this filter are unavailable in this workspace');
  }
}

/** Shown for a list with a freeze_state (v3.1-b), wherever its members would be read or changed. */
export const LIST_NOT_READY = 'This list is still being copied, or its copy failed. Wait until it is done, or delete the list and freeze the segment again';

/** Invalid filter input; the message is safe to show (HTTP 400). */
export class AudienceFilterError extends Error {}

/** The named segment is not in this workspace (or does not exist); routes answer 404. */
export class AudienceNotFoundError extends AudienceFilterError {}

/** formStatusHidden: screens with fixed codes or translated texts name it apart from other filter errors. */
export class FormStatusLimitedError extends AudienceFilterError {}

export function parseAudienceFilter(input: unknown): AudienceFilter {
  const parsed = audienceFilterSchema.safeParse(input);
  if (!parsed.success) throw new AudienceFilterError(parsed.error.issues[0]?.message ?? 'Invalid audience filter');
  return parsed.data;
}
