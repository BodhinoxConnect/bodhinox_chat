// Inbox rules and quiet messages (A04 238, 206, 224), behind INBOX_RULES_ENABLED (resolve-flags.ts), for WhatsApp and Instagram.
// - A rule has the conditions of a routing rule (routing.ts parses and matches both) and one result:
//     label   adds a label after the bots had their turn (applyLabelRules, from the inbound.actions job);
//     ignore  keeps the sender's new or closed chat closed and archived (silenceFor, in the transaction that stores the message).
// - Quiet messages: the kinds of Instagram messages without words the workspace chose store in a new or closed chat without
//   opening it. Flows and automations still run, and open it when they hand over or assign somebody (quiet-chats.ts).
// Neither ever holds back a stop or start word, a form, an order, a button tap or a reply to an ad, and neither holds back an
// answer the business waits for: one to a flow, a rule or a review request, or to what the team wrote (businessWaits, staffAsked).
// Admins manage the rules as themselves (RLS); the worker reads them. Conditions can hold a phone number: never logged or audited.
import { Prisma } from '@prisma/client';

import { parseHoldCodeMessage } from '@/lib/appointments/types';
import { withoutRef } from '@/lib/chat-links/ref';
import { parseShopOrderMessage } from '@/lib/commerce/public-shop';
import { awaitsReviewText } from '@/lib/commerce/review-jobs';
import { parseStockAlertMessage } from '@/lib/commerce/stock-alerts';
import { customKeywords, readConsentSettings } from '@/lib/contacts/channel-consent';
import { consentKeyword } from '@/lib/contacts/consent';
import { readWhatsAppConsentSettings, whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-settings';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { instagramFactsFrom } from '@/lib/flows/triggers';
import { isEmojiOnly } from '@/lib/instagram/ai-readable';
import { parsePopupCodeMessage } from '@/lib/webchat/popups';
import { isContactCards } from '@/lib/whatsapp/contact-cards';
import type { IngestInboundInput } from '@/lib/whatsapp/ingest';
import {
  INBOX_RULE_RESULTS, MAX_INBOX_RULE_NAME, MAX_INBOX_RULES, namesSenders,
  type InboxRule, type InboxRuleResult, type QuietMessageKind,
} from './inbox-rules-contract';
import { readInboxSettings } from './inbox-settings';
import { resolvePhoneMask } from './masking-apply';
import { inboundRuleContext } from './lifecycle';
import { inboxRulesEnabled } from './resolve-flags';
import { assertConditionReferences, maskRule, parseConditions, ruleMatches, unmaskedConditions, withContactFacts, type RoutingConditions } from './routing';

export * from './inbox-rules-contract';

export const INBOX_RULE_WRITE_LIMIT = { limit: 60, windowMs: 60_000 };

// ---------------------------------------------------------------- incoming messages (worker)

/** The enabled rules with this result, in their order; one with unreadable conditions matches nothing. */
async function enabledRules(tx: TenantTransaction, accountId: string, result: InboxRuleResult): Promise<{ conditions: RoutingConditions; label_id: string | null }[]> {
  const rows = await tx.$queryRaw<{ conditions: unknown; label_id: string | null }[]>`SELECT conditions,label_id::text AS label_id FROM inbox_rules
    WHERE account_id=${accountId}::uuid AND enabled AND result=${result} ORDER BY position,created_at,id LIMIT ${MAX_INBOX_RULES}`;
  return rows.flatMap((row) => {
    const conditions = parseConditions(row.conditions, false, true);
    return conditions ? [{ conditions, label_id: row.label_id }] : [];
  });
}

type RuleChat = { channel: string; whatsapp_config_id: string | null; instagram_account_id: string | null; web_widget_id: string | null; spam_at: Date | null };
const readChat = async (tx: TenantTransaction, accountId: string, conversationId: string): Promise<RuleChat | undefined> =>
  (await tx.$queryRaw<RuleChat[]>`SELECT channel,whatsapp_config_id::text AS whatsapp_config_id,instagram_account_id::text AS instagram_account_id,
    web_widget_id::text AS web_widget_id,spam_at FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`)[0];

/** The rules whose conditions all hold for this message, in their order. */
async function matching<R extends { conditions: RoutingConditions }>(tx: TenantTransaction, accountId: string, chat: RuleChat, rules: R[],
  message: { conversationId: string; contactId: string; text: string; at: Date }): Promise<R[]> {
  if (!rules.length) return [];
  const context = await withContactFacts(tx, accountId, await inboundRuleContext(tx, accountId, chat, message, message.at), rules.map((rule) => rule.conditions));
  return rules.filter((rule) => ruleMatches(rule.conditions, context));
}

/** Which kind of quiet Instagram message this is, or null: it has words, or is an answer, a tap, a file or anything else. */
export function quietKindOf(input: Pick<IngestInboundInput, 'contentType' | 'contentText' | 'interactivePayload' | 'interactiveReplyId' | 'replyToMessageId' | 'answers'>): QuietMessageKind | null {
  const facts = instagramFactsFrom(input.interactivePayload);
  if (input.interactiveReplyId || input.replyToMessageId || input.answers || facts.referral) return null;
  if (input.contentType === 'story_reply') return isEmojiOnly(input.contentText) ? 'story_emoji' : null;
  if (input.contentType !== 'share' || input.contentText?.trim() || facts.shareToStory) return null;
  return facts.storyMention ? 'story_mention' : 'shared_post';
}

/** Whether the customer's own act must always reach the team and the bots: never ignored and never quiet. */
async function alwaysOpens(tx: TenantTransaction, input: IngestInboundInput, channel: string): Promise<boolean> {
  // Every reply button, list, form, address, order and postback is stored as 'interactive', and so is a contact card, which is
  // no answer; a tap on an AI button is stored as text.
  if ((input.contentType === 'interactive' && !isContactCards(input.interactivePayload)) || input.interactiveReplyId || input.templateQuickReply || input.formReply || input.order || input.referral) return true;
  const ig = (input.interactivePayload as { ig?: { quick_reply?: unknown; referral?: unknown } } | null | undefined)?.ig;
  if (ig?.quick_reply || ig?.referral) return true;
  const text = withoutRef(input.contentText ?? '');
  if (!text.trim()) return false;
  // A booking, shop order, stock alert or pop-up code the customer sent from one of our pages.
  if (parseHoldCodeMessage(text) || parseShopOrderMessage(text) || parseStockAlertMessage(text) || parsePopupCodeMessage(text)) return true;
  const custom = channel === 'instagram' ? customKeywords(await readConsentSettings(tx, input.accountId))
    : whatsappConsentSettingsEnabled() ? await readWhatsAppConsentSettings(tx, input.accountId).then((s) => ({ optOut: s.opt_out_keywords, optIn: s.opt_in_keywords }))
      : null;
  return consentKeyword(text, custom) !== null;
}

/**
 * Whether the business waits for this sender's answer, so a rule must not swallow it: a flow or a rule is under way or waits for a
 * reply, the team wrote after the chat was closed and nothing automatic did since, or the text answers a review request.
 */
async function businessWaits(tx: TenantTransaction, input: IngestInboundInput, channel: string): Promise<boolean> {
  const { accountId, conversationId, contactId } = input;
  const [row] = await tx.$queryRaw<{ waits: boolean }[]>`SELECT EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=c.account_id AND r.conversation_id=c.id AND r.status='active')
      OR EXISTS(SELECT 1 FROM automation_pending_executions p WHERE p.account_id=c.account_id AND p.contact_id=c.contact_id AND p.status='awaiting_reply' AND p.run_at>now())
      OR COALESCE((SELECT m.sender_type='agent' AND m.created_at>c.resolved_at FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
        AND m.sender_type<>'customer' ORDER BY m.created_at DESC,m.arrival_sequence DESC LIMIT 1),false) AS waits
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
  if (row?.waits) return true;
  return channel === 'whatsapp' && input.contentType === 'text' && !!input.contentText && awaitsReviewText(tx, { accountId, contactId, text: input.contentText });
}

/** Whether the newest message to the customer is the team's own, from the last 24 hours: a post or emoji may then be the answer. */
async function staffAsked(tx: TenantTransaction, input: IngestInboundInput): Promise<boolean> {
  const [last] = await tx.$queryRaw<{ asked: boolean }[]>`SELECT m.sender_type='agent' AND m.created_at>${input.createdAt}::timestamptz-interval '24 hours' AS asked
    FROM messages m WHERE m.account_id=${input.accountId}::uuid AND m.conversation_id=${input.conversationId}::uuid AND m.sender_type<>'customer'
    ORDER BY m.created_at DESC,m.arrival_sequence DESC LIMIT 1`;
  return last?.asked === true;
}

/**
 * How a message that is about to be stored keeps its chat closed: 'ignored' (a rule), 'quiet' (its kind), or null, as always.
 * Only for a closed chat, or a new one: open, with no message yet and nobody assigned. The caller holds the chat's row.
 */
export async function silenceFor(tx: TenantTransaction, input: IngestInboundInput,
  chat: { status: string; channel: string; assigned_agent_id: string | null; spam_at: Date | null }): Promise<'ignored' | 'quiet' | null> {
  if (!inboxRulesEnabled() || (chat.channel !== 'whatsapp' && chat.channel !== 'instagram') || chat.spam_at) return null;
  if (chat.status !== 'closed') {
    if (chat.assigned_agent_id) return null;
    const [any] = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM messages
      WHERE account_id=${input.accountId}::uuid AND conversation_id=${input.conversationId}::uuid LIMIT 1`;
    if (any) return null;
  }
  if (await alwaysOpens(tx, input, chat.channel)) return null;
  const rules = (await enabledRules(tx, input.accountId, 'ignore')).filter((rule) => namesSenders(rule.conditions));
  const stored = rules.length ? await readChat(tx, input.accountId, input.conversationId) : undefined;
  if (stored && (await matching(tx, input.accountId, stored, rules, { conversationId: input.conversationId, contactId: input.contactId,
    text: isContactCards(input.interactivePayload) ? '' : input.contentText ?? '', at: input.createdAt })).length && !await businessWaits(tx, input, chat.channel)) return 'ignored';
  const kind = chat.channel === 'instagram' ? quietKindOf(input) : null;
  return kind && (await readInboxSettings(tx, input.accountId)).instagram_quiet_messages?.includes(kind) && !await staffAsked(tx, input) ? 'quiet' : null;
}

/**
 * Closes a new chat before its first message is stored, so nobody is asked to answer it: no first-reply clock starts, no
 * conversation.closed webhook and no CRM note goes out, and its history says it closed by itself, not by a member.
 */
export async function closeNewChat(tx: TenantTransaction, input: { accountId: string; userId: string; conversationId: string }): Promise<void> {
  await tx.$queryRaw`SELECT set_config('app.bulk_action','on',true),set_config('app.user_id','',true)`;
  await tx.$executeRaw`UPDATE conversations SET status='closed',updated_at=now()
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid AND status<>'closed'`;
  await tx.$queryRaw`SELECT set_config('app.bulk_action','',true),set_config('app.user_id',${input.userId},true)`;
}

/**
 * Adds the labels of every matching rule, after the bots had their turn. Local and transactional, so a retried job repeats it
 * safely. A rule without words only counts for the message that opened the chat, so a label the team removed does not come
 * back. No label is removed, and a second topic is skipped (trigger conversation_label_links_one_topic): the first rule wins.
 */
export async function applyLabelRules(input: { accountId: string; conversationId: string; contactId: string; messageId: string; text: string; opened: boolean }): Promise<number> {
  if (!inboxRulesEnabled()) return 0;
  const { accountId, conversationId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rules = (await enabledRules(tx, accountId, 'label')).filter((rule) => input.opened || rule.conditions.keywords_any?.length);
    const chat = rules.length ? await readChat(tx, accountId, conversationId) : undefined;
    if (!chat || chat.spam_at || chat.channel === 'webchat') return 0;
    const [message] = await tx.$queryRaw<{ at: Date }[]>`SELECT created_at AS at FROM messages WHERE account_id=${accountId}::uuid AND id=${input.messageId}::uuid`;
    let added = 0;
    for (const rule of await matching(tx, accountId, chat, rules, { ...input, at: message?.at ?? new Date() }))
      added += await tx.$executeRaw`INSERT INTO conversation_label_links(account_id,conversation_id,label_id)
        SELECT c.account_id,c.id,${rule.label_id}::uuid FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid
        ON CONFLICT DO NOTHING`;
    return added;
  }, getWorkerPrisma());
}

// ---------------------------------------------------------------- the list (admins)

export type InboxRuleErrorCode =
  | 'invalid_name' | 'invalid_enabled' | 'invalid_conditions' | 'invalid_result' | 'invalid_label' | 'invalid_order'
  | 'ignore_needs_sender' | 'unknown_label' | 'limit' | 'not_found';

/** A tag, number or custom field the workspace does not have is a RoutingRuleError: unknown_tag | unknown_number | unknown_field. */
export class InboxRuleError extends Error {
  constructor(readonly code: InboxRuleErrorCode, readonly status: 400 | 404 | 409 = 400) {
    super(code);
    this.name = 'InboxRuleError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type RuleRow = Omit<InboxRule, 'conditions' | 'created_at' | 'updated_at'> & { conditions: unknown; created_at: Date; updated_at: Date };
const COLUMNS = Prisma.raw('id::text AS id,name,position,enabled,conditions,result,label_id::text AS label_id,created_at,updated_at');
const toRule = (row: RuleRow): InboxRule => ({ ...row, conditions: parseConditions(row.conditions, false, true) ?? {},
  created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString() });

const selectRules = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<RuleRow[]>`SELECT ${COLUMNS} FROM inbox_rules
  WHERE account_id=${accountId}::uuid ORDER BY position,created_at,id`;

/** One writer at a time per workspace, the same lock as the table's trigger: the limit and the order. */
const lockRules = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inbox_rules:${accountId}`}, 0))`;

/** Ids and settings only: never the name or the conditions. */
const audit = (tx: TenantTransaction, tenant: TenantContext, action: string, id: string | null, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${tenant.accountId}::uuid,${tenant.userId}::uuid,${action},${id},${JSON.stringify(metadata)}::jsonb)`;

type RuleValues = Pick<InboxRule, 'name' | 'enabled' | 'conditions' | 'result' | 'label_id'>;

/** The body over the stored rule (over an empty one for a new rule), validated as a whole. */
function ruleValues(body: unknown, stored: RuleValues | null): RuleValues {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const given = input.name === undefined && stored ? stored.name : input.name;
  const name = typeof given === 'string' ? given.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!name || name.includes('\0') || [...name].length > MAX_INBOX_RULE_NAME) throw new InboxRuleError('invalid_name');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new InboxRuleError('invalid_enabled');
  const conditions = input.conditions === undefined && stored ? stored.conditions : parseConditions(input.conditions, false, true);
  if (!conditions) throw new InboxRuleError('invalid_conditions');
  const result = input.result === undefined && stored ? stored.result : input.result;
  if (!(INBOX_RULE_RESULTS as readonly unknown[]).includes(result)) throw new InboxRuleError('invalid_result');
  if (result === 'ignore') {
    if (!namesSenders(conditions)) throw new InboxRuleError('ignore_needs_sender');
    return { name, enabled: input.enabled === undefined ? stored?.enabled === true : input.enabled, conditions, result, label_id: null };
  }
  const label = input.label_id === undefined ? stored?.label_id : input.label_id;
  if (typeof label !== 'string' || !UUID.test(label)) throw new InboxRuleError('invalid_label');
  return { name, enabled: input.enabled === undefined ? stored?.enabled === true : input.enabled, conditions, result: 'label', label_id: label.toLowerCase() };
}

/** The label, tags, number and custom fields a rule names must belong to this workspace. */
async function assertReferences(tx: TenantTransaction, accountId: string, rule: RuleValues): Promise<void> {
  await assertConditionReferences(tx, accountId, rule.conditions);
  if (rule.label_id && !(await tx.$queryRaw<{ id: string }[]>`SELECT id FROM conversation_labels
    WHERE account_id=${accountId}::uuid AND id=${rule.label_id}::uuid`).length) throw new InboxRuleError('unknown_label');
}

export async function listInboxRules(tenant: TenantContext): Promise<InboxRule[]> {
  const mask = await resolvePhoneMask(tenant);
  return (await withTenant(tenant, (tx) => selectRules(tx, tenant.accountId))).map((row) => maskRule(toRule(row), mask));
}

/** Adds a rule at the end of the list, always turned off. */
export async function createInboxRule(tenant: TenantContext, body: unknown): Promise<InboxRule> {
  const rule = ruleValues(body, null);
  if (await resolvePhoneMask(tenant)) unmaskedConditions(rule.conditions, null);
  return withTenant(tenant, async (tx) => {
    await lockRules(tx, tenant.accountId);
    const [now] = await tx.$queryRaw<{ n: number; next: number }[]>`SELECT count(*)::int AS n,COALESCE(max(position)+1,0)::int AS next
      FROM inbox_rules WHERE account_id=${tenant.accountId}::uuid`;
    if (now.n >= MAX_INBOX_RULES) throw new InboxRuleError('limit', 409);
    await assertReferences(tx, tenant.accountId, rule);
    const [row] = await tx.$queryRaw<RuleRow[]>`INSERT INTO inbox_rules(account_id,name,position,conditions,result,label_id)
      VALUES(${tenant.accountId}::uuid,${rule.name},${now.next},${JSON.stringify(rule.conditions)}::jsonb,${rule.result},${rule.label_id}::uuid) RETURNING ${COLUMNS}`;
    await audit(tx, tenant, 'inbox.rule_created', row.id, { result: rule.result });
    return toRule(row);
  });
}

/**
 * Changes what the body names. The references are checked when they are given or the rule is turned on, so a rule whose tag
 * was deleted (it matches nothing) can still be renamed or turned off.
 */
export async function updateInboxRule(tenant: TenantContext, id: string, body: unknown): Promise<InboxRule> {
  if (!UUID.test(id)) throw new InboxRuleError('not_found', 404);
  const mask = await resolvePhoneMask(tenant);
  return withTenant(tenant, async (tx) => {
    const [stored] = await tx.$queryRaw<RuleRow[]>`SELECT ${COLUMNS} FROM inbox_rules WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
    if (!stored) throw new InboxRuleError('not_found', 404);
    const before = toRule(stored);
    const rule = ruleValues(body, before);
    const given = body as Record<string, unknown>;
    if (mask && given?.conditions !== undefined) rule.conditions = unmaskedConditions(rule.conditions, before.conditions);
    if ((rule.enabled && !before.enabled) || ['conditions', 'result', 'label_id'].some((key) => given?.[key] !== undefined))
      await assertReferences(tx, tenant.accountId, rule);
    const [row] = await tx.$queryRaw<RuleRow[]>`UPDATE inbox_rules SET name=${rule.name},enabled=${rule.enabled},conditions=${JSON.stringify(rule.conditions)}::jsonb,
        result=${rule.result},label_id=${rule.label_id}::uuid,updated_at=now()
      WHERE account_id=${tenant.accountId}::uuid AND id=${before.id}::uuid RETURNING ${COLUMNS}`;
    await audit(tx, tenant, 'inbox.rule_updated', row.id, { result: rule.result, enabled: rule.enabled });
    return maskRule(toRule(row), mask);
  });
}

export async function deleteInboxRule(tenant: TenantContext, id: string): Promise<void> {
  if (!UUID.test(id)) throw new InboxRuleError('not_found', 404);
  await withTenant(tenant, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; result: string }[]>`DELETE FROM inbox_rules
      WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid RETURNING id::text AS id,result`;
    if (!row) throw new InboxRuleError('not_found', 404);
    await audit(tx, tenant, 'inbox.rule_deleted', row.id, { result: row.result });
  });
}

/** Sorts the list: `{ ids }` holds every rule exactly once. The order decides which topic a chat gets when two rules match. */
export async function reorderInboxRules(tenant: TenantContext, body: unknown): Promise<InboxRule[]> {
  const ids = (body as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids) || ids.length > MAX_INBOX_RULES || !ids.every((id) => typeof id === 'string' && UUID.test(id))) throw new InboxRuleError('invalid_order');
  const order = [...new Set(ids.map((id: string) => id.toLowerCase()))];
  const mask = await resolvePhoneMask(tenant);
  return withTenant(tenant, async (tx) => {
    await lockRules(tx, tenant.accountId);
    const rules = await selectRules(tx, tenant.accountId);
    if (order.length !== ids.length || order.length !== rules.length || !rules.every((rule) => order.includes(rule.id))) throw new InboxRuleError('invalid_order');
    await tx.$executeRaw`UPDATE inbox_rules r SET position=o.ord-1 FROM unnest(${order}::uuid[]) WITH ORDINALITY AS o(id,ord)
      WHERE r.account_id=${tenant.accountId}::uuid AND r.id=o.id AND r.position<>o.ord-1`;
    await audit(tx, tenant, 'inbox.rules_sorted', null, { count: order.length });
    return (await selectRules(tx, tenant.accountId)).map((row) => maskRule(toRule(row), mask));
  });
}
