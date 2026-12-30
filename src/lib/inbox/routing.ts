import { Prisma } from '@prisma/client';
import { hotLeadsEnabled } from '@/lib/ai/hot-leads-flag';
import { LEAD_TEMPERATURES, leadTemperature } from '@/lib/ai/assess/temperature';
import { hasAdminCustomRole } from '@/lib/auth/custom-roles';
import { ownerFromAssignment } from '@/lib/contacts/owner-auto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { agentStatusV2Enabled } from '@/lib/presence-away';
import { teamExists, teamMemberIds } from '@/lib/teams/teams';
import { membersWithChannelAccess, type ConversationChannelRef } from './channel-access';
import { membersOnShift } from './hours';
import { maskContactIdentifier, resolvePhoneMask } from './masking-apply';
import { notSpamSql } from './spam/config';
import { AUTO_ASSIGN_MODES, type AutoAssignMethod, type AutoAssignMode, type ConversationChannel } from '@/types';
import { messengerEnabled } from '@/lib/messenger/config';
import { webchatEnabled } from '@/lib/webchat/config';

/**
 * Routing rules (routing_rules): when a customer message leaves a conversation
 * unassigned and not handled by a bot, the first enabled rule (by position)
 * whose conditions all match assigns it, to one member or round robin over a
 * list. A rule with reassign_after_minutes hands a still-unanswered
 * conversation to the next member on its list after that long (the
 * inbox.reassign job, see src/lib/inbox/jobs.ts).
 *
 * Stage 5: workspace_inbox_settings.auto_assign_mode picks how: 'rules' (the
 * default, everything above), 'basic' (an even spread over online agents) or
 * 'off' (nothing is assigned). In every mode a member at their
 * account_memberships.max_open_conversations is skipped; when everyone is full
 * the conversation stays unassigned.
 *
 * ie-c (ROUTING_WORKLOAD_ENABLED): workspace_inbox_settings.auto_assign_method
 * 'fewest_open' gives the chat to the eligible member with the fewest open
 * chats wherever several members share them (a round robin or team rule, the
 * 'basic' mode and the reassign hand-off). Equal counts go by rotation, so the
 * position still advances. Who is eligible does not change.
 *
 * v3.0-d (ROUTING_V2_ENABLED): conditions.contact_fields compares the contact's
 * fields and custom fields; while the switch is off, or once a named custom field
 * is deleted, such a rule matches nothing. Every automatic pick also skips members
 * outside their shift at the time of the pick (shifts exist only while
 * WORKING_HOURS_V2_ENABLED is on too). AGENT_STATUS_V2_ENABLED: Busy members are
 * skipped wherever Away ones are, and in 'basic' mode.
 *
 * v3.4-a (ROUTING_V2_ENABLED and AI_HOT_LEADS_ENABLED): conditions.lead_temperature compares the contact's newest lead score, as its
 * badge shows it. Without a score, or while one switch is off, such a rule matches nothing. The score comes after the message, so a chat
 * that crosses the hot line gets one more pick from these rules alone (routeHotLead in lifecycle.ts).
 *
 * Admins manage rules through /api/inbox/routing-rules as themselves (RLS
 * admin write). The worker only reads rules and advances the round-robin
 * position. Only owners, admins and agents can receive conversations; a member
 * who left or became a viewer is skipped.
 */

import {
  CONTACT_FIELD_KEYS, FIELD_OPS, MAX_FIELD_CONDITIONS, MAX_FIELD_VALUE, MAX_KEYWORD_LENGTH, MAX_KEYWORDS, MAX_REASSIGN_MINUTES, MAX_ROUND_ROBIN_MEMBERS, MAX_ROUTING_RULES, MAX_RULE_NAME, MAX_TAG_CONDITIONS,
  type AssignTo, type ContactFieldCondition, type ContactFieldKey, type FieldOp, type RoutingConditions, type RoutingRule, type RoutingRuleInput,
} from './routing-contract';

export * from './routing-contract';

export type RoutingErrorCode =
  | 'invalid_name' | 'invalid_conditions' | 'invalid_assignee' | 'invalid_reassign' | 'invalid_order'
  | 'unknown_tag' | 'unknown_member' | 'unknown_number' | 'unknown_team' | 'unknown_widget' | 'unknown_field' | 'conditions_masked' | 'limit' | 'not_found' | 'invalid_capacity' | 'owner_only';

export class RoutingRuleError extends Error {
  constructor(readonly code: RoutingErrorCode, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(code);
    this.name = 'RoutingRuleError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function uuidList(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max || !value.every(isUuid)) return null;
  return [...new Set(value.map((id) => id.toLowerCase()))];
}

/** Lower-cased, NFKC-normalised, whitespace-collapsed text for keyword matching. */
export function normalizeKeywordText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export const routingV2Enabled = (env: Record<string, string | undefined> = process.env): boolean => env.ROUTING_V2_ENABLED === 'true';

/** Rules on the lead temperature (v3.4-a) may be saved and match. */
export const leadRoutingEnabled = (env: Record<string, string | undefined> = process.env): boolean => routingV2Enabled(env) && hotLeadsEnabled(env);

/** The text two field values are compared as; a phone number is its digits. */
const fieldText = (text: string, phone: boolean) => (phone ? normalizeKeywordText(text).replace(/\D/g, '') : normalizeKeywordText(text));

function parseFieldConditions(value: unknown): ContactFieldCondition[] | null {
  if (!Array.isArray(value) || value.length > MAX_FIELD_CONDITIONS) return null;
  const out: ContactFieldCondition[] = [];
  for (const item of value) {
    if (!isObject(item) || Object.keys(item).some((key) => !['field', 'custom_field_id', 'op', 'value'].includes(key))) return null;
    if (!(FIELD_OPS as readonly unknown[]).includes(item.op)) return null;
    const op = item.op as FieldOp;
    let target: { field: ContactFieldKey } | { custom_field_id: string };
    if (item.field !== undefined && item.custom_field_id === undefined && (CONTACT_FIELD_KEYS as readonly unknown[]).includes(item.field))
      target = { field: item.field as ContactFieldKey };
    else if (item.field === undefined && isUuid(item.custom_field_id)) target = { custom_field_id: item.custom_field_id.toLowerCase() };
    else return null;
    if (op === 'is_set' || op === 'is_not_set') {
      out.push({ ...target, op });
      continue;
    }
    if (typeof item.value !== 'string') return null;
    const text = fieldText(item.value, item.field === 'phone');
    if (!text || text.length > MAX_FIELD_VALUE) return null;
    out.push({ ...target, op, value: text });
  }
  return out;
}

/**
 * allowWebchat: writes pass webchatEnabled() so 'webchat' is refused while the switch is off; reads of
 * stored rules pass true so a rule saved while it was on keeps its channel after a rollback (otherwise
 * it would list as 'Any channel' and a re-save would turn it into a catch-all). allowFields: the same for
 * contact_fields (v3.0-d), with routingV2Enabled(). allowMessenger (v2.3-f): the same for 'messenger', with
 * messengerEnabled(); inbox rules never pass it, because they skip Messenger chats. allowLead (v3.4-a): the same for
 * lead_temperature, with leadRoutingEnabled(); inbox rules never pass it either.
 */
export function parseConditions(value: unknown, allowWebchat = false, allowFields = false, allowMessenger = false, allowLead = false): RoutingConditions | null {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) return null;
  const allowed = new Set(['tags_any', 'keywords_any', 'whatsapp_config_id', 'channel', 'web_widget_id', 'within_working_hours', 'contact_fields', 'lead_temperature']);
  if (Object.keys(value).some((key) => !allowed.has(key))) return null;
  const out: RoutingConditions = {};
  if (value.tags_any !== undefined) {
    const tags = uuidList(value.tags_any, MAX_TAG_CONDITIONS);
    if (!tags) return null;
    if (tags.length) out.tags_any = tags;
  }
  if (value.keywords_any !== undefined) {
    if (!Array.isArray(value.keywords_any) || value.keywords_any.length > MAX_KEYWORDS) return null;
    const keywords: string[] = [];
    for (const keyword of value.keywords_any) {
      if (typeof keyword !== 'string') return null;
      const normalized = normalizeKeywordText(keyword);
      if (normalized.length > MAX_KEYWORD_LENGTH) return null;
      if (normalized && !keywords.includes(normalized)) keywords.push(normalized);
    }
    if (keywords.length) out.keywords_any = keywords;
  }
  if (value.whatsapp_config_id !== undefined && value.whatsapp_config_id !== null) {
    if (!isUuid(value.whatsapp_config_id)) return null;
    out.whatsapp_config_id = value.whatsapp_config_id.toLowerCase();
  }
  if (value.channel !== undefined && value.channel !== null) {
    // 'webchat' only when the caller allows it (writes: only while website chat is switched on, v1.2-w2).
    if (value.channel !== 'whatsapp' && value.channel !== 'instagram' && !(value.channel === 'webchat' && allowWebchat)
      && !(value.channel === 'messenger' && allowMessenger)) return null;
    out.channel = value.channel;
  }
  if (value.web_widget_id !== undefined && value.web_widget_id !== null) {
    if (!allowWebchat || out.channel !== 'webchat' || !isUuid(value.web_widget_id)) return null;
    out.web_widget_id = value.web_widget_id.toLowerCase();
  }
  if (value.within_working_hours !== undefined && value.within_working_hours !== null) {
    if (typeof value.within_working_hours !== 'boolean') return null;
    out.within_working_hours = value.within_working_hours;
  }
  if (value.contact_fields !== undefined && value.contact_fields !== null) {
    const fields = parseFieldConditions(value.contact_fields);
    if (!fields || (fields.length && !allowFields)) return null;
    if (fields.length) out.contact_fields = fields;
  }
  if (value.lead_temperature !== undefined && value.lead_temperature !== null) {
    const lead = LEAD_TEMPERATURES.find((temperature) => temperature === value.lead_temperature);
    if (!lead || !allowLead) return null;
    out.lead_temperature = lead;
  }
  return out;
}

const asksPhone = (conditions: RoutingConditions | null): boolean =>
  !!conditions?.contact_fields?.some((c) => 'field' in c && c.field === 'phone' && c.value !== undefined);

/** A rule as this member may see it: phone values in its conditions are masked for a member whose numbers are masked. Inbox rules use this too. */
export function maskRule<R extends { conditions: RoutingConditions }>(rule: R, mask: boolean): R {
  if (!mask || !asksPhone(rule.conditions)) return rule;
  return { ...rule, conditions: { ...rule.conditions, contact_fields: rule.conditions.contact_fields?.map((c) =>
    ('field' in c && c.field === 'phone' && c.value !== undefined ? { ...c, value: String(maskContactIdentifier(c.value)) } : c)) } };
}

/**
 * The conditions to store when a member whose numbers are masked sends them: what they were shown, sent back unchanged, keeps
 * the stored ones. Any other write with a phone value, before or after, is refused, so a masked value is never saved.
 */
export function unmaskedConditions(sent: RoutingConditions, stored: RoutingConditions | null): RoutingConditions {
  if (!asksPhone(sent) && !asksPhone(stored)) return sent;
  const shown = stored && parseConditions(maskRule({ conditions: stored }, true).conditions, true, true, true, true);
  if (stored && JSON.stringify(shown) === JSON.stringify(sent)) return stored;
  throw new RoutingRuleError('conditions_masked', 403);
}

export function parseAssignTo(value: unknown): AssignTo | null {
  if (!isObject(value)) return null;
  if (value.mode === 'member') return isUuid(value.user_id) ? { mode: 'member', user_id: value.user_id.toLowerCase() } : null;
  if (value.mode === 'round_robin') {
    const ids = uuidList(value.user_ids, MAX_ROUND_ROBIN_MEMBERS);
    return ids && ids.length ? { mode: 'round_robin', user_ids: ids } : null;
  }
  if (value.mode === 'team') return isUuid(value.team_id) ? { mode: 'team', team_id: value.team_id.toLowerCase() } : null;
  return null;
}

/**
 * Validate a create/update body. Throws RoutingRuleError with a field code. `update`: contact and lead conditions pass while
 * their switches are off too; updateRoutingRule then takes only the ones the rule already has.
 */
export function parseRoutingRuleInput(body: unknown, update = false): RoutingRuleInput {
  if (!isObject(body)) throw new RoutingRuleError('invalid_name');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > MAX_RULE_NAME) throw new RoutingRuleError('invalid_name');
  const conditions = parseConditions(body.conditions, webchatEnabled(), update || routingV2Enabled(), messengerEnabled(), update || leadRoutingEnabled());
  if (!conditions) throw new RoutingRuleError('invalid_conditions');
  const assignTo = parseAssignTo(body.assign_to);
  if (!assignTo) throw new RoutingRuleError('invalid_assignee');
  const reassign = body.reassign_after_minutes ?? null;
  if (reassign !== null && (!Number.isInteger(reassign) || (reassign as number) < 1 || (reassign as number) > MAX_REASSIGN_MINUTES))
    throw new RoutingRuleError('invalid_reassign');
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new RoutingRuleError('invalid_conditions');
  return { name, enabled: body.enabled !== false, conditions, assign_to: assignTo, reassign_after_minutes: reassign as number | null };
}

/** Rule rows read from the database: anything malformed matches nothing. */
export function readRule(row: { conditions: unknown; assign_to: unknown }): { conditions: RoutingConditions; assignTo: AssignTo } | null {
  const conditions = parseConditions(row.conditions, true, true, true, true);
  const assignTo = parseAssignTo(row.assign_to);
  return conditions && assignTo ? { conditions, assignTo } : null;
}

/** The contact's values for contact_fields conditions; custom holds only fields that still exist. */
export interface ContactFacts {
  fields: Record<ContactFieldKey, string | null>;
  custom: ReadonlyMap<string, string | null>;
}

export interface RoutingContext {
  tagIds: ReadonlySet<string>;
  text: string;
  whatsappConfigId: string | null;
  /**
   * The conversation's channel (Phase 11). A caller that does not pass it
   * matches no rule with a channel condition, so a conversation is never
   * routed by a guess at its channel.
   */
  channel?: ConversationChannel;
  /** The Instagram account of an Instagram conversation: per-channel team access skips members without it. */
  instagramAccountId?: string | null;
  /** The website widget of a web chat (v1.2-w7). */
  webWidgetId?: string | null;
  /** The Facebook Page (messenger_pages.id) of a Messenger chat (v2.3-f), for per-channel team access. */
  messengerPageId?: string | null;
  withinWorkingHours: boolean;
  /** v3.0-d: whose fields contact_fields conditions compare; pickRoutingRule loads `contact` from it when a rule needs it. */
  contactId?: string;
  contact?: ContactFacts;
  /** v3.4-a: the contact's newest lead score (null: none); pickRoutingRule loads it when a rule needs it and the caller did not give it. */
  leadScore?: number | null;
}

/** The conversation's channel ids for per-channel team access (channel-access.ts). */
function channelRef(context: RoutingContext): ConversationChannelRef {
  return { channel: context.channel ?? 'whatsapp', whatsapp_config_id: context.whatsappConfigId, instagram_account_id: context.instagramAccountId ?? null,
    messenger_page_id: context.messengerPageId ?? null };
}

/** One contact field condition; a custom field that no longer exists never holds, whatever the comparison. */
export function fieldConditionHolds(condition: ContactFieldCondition, facts: ContactFacts): boolean {
  const custom = 'custom_field_id' in condition;
  if (custom && !facts.custom.has(condition.custom_field_id)) return false;
  const raw = custom ? facts.custom.get(condition.custom_field_id) : facts.fields[condition.field];
  const text = fieldText(raw ?? '', !custom && condition.field === 'phone');
  if (condition.op === 'is_set') return text !== '';
  if (condition.op === 'is_not_set') return text === '';
  const value = condition.value;
  if (!value) return false;
  switch (condition.op) {
    case 'equals': return text === value;
    case 'not_equals': return text !== value;
    case 'contains': return text.includes(value);
    case 'starts_with': return text.startsWith(value);
  }
}

/** Every condition present must hold; a rule without conditions matches everything. */
export function ruleMatches(conditions: RoutingConditions, context: RoutingContext): boolean {
  if (conditions.tags_any?.length && !conditions.tags_any.some((id) => context.tagIds.has(id))) return false;
  if (conditions.keywords_any?.length) {
    const text = normalizeKeywordText(context.text);
    if (!conditions.keywords_any.some((keyword) => text.includes(keyword))) return false;
  }
  if (conditions.whatsapp_config_id && conditions.whatsapp_config_id !== context.whatsappConfigId?.toLowerCase()) return false;
  if (conditions.channel && conditions.channel !== context.channel) return false;
  if (conditions.web_widget_id && conditions.web_widget_id !== context.webWidgetId?.toLowerCase()) return false;
  if (conditions.within_working_hours !== undefined && conditions.within_working_hours !== context.withinWorkingHours) return false;
  if (conditions.contact_fields?.length) {
    const facts = context.contact;
    // No facts (the switch is off, or the contact is gone): never broader than the admin wrote.
    if (!facts || !conditions.contact_fields.every((condition) => fieldConditionHolds(condition, facts))) return false;
  }
  // No score (the switch is off, or none yet): never broader than the admin wrote.
  if (conditions.lead_temperature && (typeof context.leadScore !== 'number' || leadTemperature(context.leadScore) !== conditions.lead_temperature)) return false;
  return true;
}

/** Members named directly by the rule; a team rule names none until resolved (resolveAssignTo). */
export function ruleMembers(assignTo: AssignTo): string[] {
  if (assignTo.mode === 'team') return [];
  return assignTo.mode === 'member' ? [assignTo.user_id] : assignTo.user_ids;
}

/** A team target becomes a round robin over the team's current members; other targets are unchanged. */
export async function resolveAssignTo(tx: TenantTransaction, accountId: string, assignTo: AssignTo): Promise<AssignTo> {
  if (assignTo.mode !== 'team') return assignTo;
  return { mode: 'round_robin', user_ids: await teamMemberIds(tx, accountId, assignTo.team_id) };
}

/**
 * The next member to receive a conversation: the eligible member after
 * `last` in list order (wrapping), or the first eligible one.
 */
export function pickAssignee(assignTo: AssignTo, eligible: ReadonlySet<string>, last: string | null): string | null {
  const list = ruleMembers(assignTo).filter((id) => eligible.has(id));
  if (!list.length) return null;
  if (assignTo.mode !== 'round_robin') return list[0];
  const all = assignTo.user_ids;
  const start = last ? all.indexOf(last.toLowerCase()) : -1;
  for (let step = 1; step <= all.length; step++) {
    const candidate = all[(start + step + all.length) % all.length];
    if (eligible.has(candidate)) return candidate;
  }
  return list[0];
}

/** The member after `current` for a reassignment; never `current` itself. */
export function nextReassignee(assignTo: AssignTo, eligible: ReadonlySet<string>, current: string): string | null {
  const all = ruleMembers(assignTo);
  const start = all.indexOf(current.toLowerCase());
  for (let step = 1; step <= all.length; step++) {
    const candidate = all[(start + step + all.length) % all.length];
    if (candidate !== current.toLowerCase() && eligible.has(candidate)) return candidate;
  }
  return null;
}

/** Members who can own conversations (owner/admin/agent), among `ids`. */
export async function eligibleMembers(tx: TenantTransaction, accountId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text AS user_id FROM account_memberships
    WHERE account_id=${accountId}::uuid AND user_id=ANY(${ids}::uuid[]) AND role IN ('owner','admin','agent')`;
  return new Set(rows.map((row) => row.user_id.toLowerCase()));
}

/**
 * `members` without those who switched themselves to Away (member_presence.manual_away,
 * owner decision D2). Automatic picks only (rules, reassignment, round robin): a person
 * assigning a chat by hand may still give it to an away member. With AGENT_STATUS_V2_ENABLED
 * (v3.0-d) also without those who are Busy (manual_busy).
 */
export async function withoutAway(tx: TenantTransaction, accountId: string, members: ReadonlySet<string>): Promise<Set<string>> {
  if (!members.size) return new Set();
  const away = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text AS user_id FROM member_presence
    WHERE account_id=${accountId}::uuid AND user_id=ANY(${[...members]}::uuid[])
      AND (manual_away ${agentStatusV2Enabled() ? Prisma.sql`OR manual_busy` : Prisma.empty})`;
  const skip = new Set(away.map((row) => row.user_id.toLowerCase()));
  return new Set([...members].filter((id) => !skip.has(id)));
}

/** `members` without those outside their shift at `at` (v3.0-d). Everyone, without a query, while ROUTING_V2_ENABLED is off. */
export async function onShift(tx: TenantTransaction, accountId: string, members: ReadonlySet<string>, at: Date = new Date()): Promise<Set<string>> {
  if (!routingV2Enabled() || !members.size) return new Set(members);
  return membersOnShift(tx, accountId, [...members], at);
}

/**
 * The target with a team resolved to its members, and those who may take this conversation now: an owner, admin or
 * agent with access to its channel, not Away or Busy, under their max_open_conversations and on shift at `at`.
 */
export async function eligibleForAssignTo(tx: TenantTransaction, accountId: string, target: AssignTo,
  conversation: ConversationChannelRef, at: Date = new Date()): Promise<{ assignTo: AssignTo; eligible: Set<string> }> {
  const assignTo = await resolveAssignTo(tx, accountId, target);
  const eligible = await onShift(tx, accountId, await withinCapacity(tx, accountId, await withoutAway(tx, accountId,
    await membersWithChannelAccess(tx, accountId, await eligibleMembers(tx, accountId, ruleMembers(assignTo)), conversation))), at);
  return { assignTo, eligible };
}

/** The custom fields a rule's contact_fields conditions name, each once. */
function customFieldIds(conditions: RoutingConditions): string[] {
  return [...new Set((conditions.contact_fields ?? []).flatMap((c) => ('custom_field_id' in c ? [c.custom_field_id] : [])))];
}

// ---------------------------------------------------------------- admin CRUD

type RuleRow = {
  id: string; name: string; position: number; enabled: boolean; conditions: unknown; assign_to: unknown;
  reassign_after_minutes: number | null; created_at: Date; updated_at: Date;
};

function toRule(row: RuleRow): RoutingRule {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    enabled: row.enabled,
    conditions: parseConditions(row.conditions, true, true, true, true) ?? {},
    assign_to: parseAssignTo(row.assign_to) ?? { mode: 'round_robin', user_ids: [] },
    reassign_after_minutes: row.reassign_after_minutes,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

async function selectRules(tx: TenantTransaction, accountId: string): Promise<RuleRow[]> {
  return tx.$queryRaw<RuleRow[]>`SELECT id::text AS id,name,position,enabled,conditions,assign_to,reassign_after_minutes,created_at,updated_at
    FROM routing_rules WHERE account_id=${accountId}::uuid ORDER BY position,created_at,id`;
}

/** Tags, numbers, widgets and custom fields a rule's conditions name must belong to this workspace (inbox rules use this too). */
export async function assertConditionReferences(tx: TenantTransaction, accountId: string, conditions: RoutingConditions, fieldsKept = false): Promise<void> {
  const tags = conditions.tags_any ?? [];
  if (tags.length) {
    const found = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM tags
      WHERE account_id=${accountId}::uuid AND id=ANY(${tags}::uuid[])`;
    if (found[0]?.n !== tags.length) throw new RoutingRuleError('unknown_tag');
  }
  if (conditions.whatsapp_config_id) {
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM whatsapp_config
      WHERE account_id=${accountId}::uuid AND id=${conditions.whatsapp_config_id}::uuid`;
    if (!found.length) throw new RoutingRuleError('unknown_number');
  }
  if (conditions.web_widget_id) {
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM web_widgets
      WHERE account_id=${accountId}::uuid AND id=${conditions.web_widget_id}::uuid AND deleted_at IS NULL`;
    if (!found.length) throw new RoutingRuleError('unknown_widget');
  }
  const customFields = fieldsKept ? [] : customFieldIds(conditions);
  if (customFields.length) {
    const found = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM custom_fields
      WHERE account_id=${accountId}::uuid AND id=ANY(${customFields}::uuid[])`;
    if (found[0]?.n !== customFields.length) throw new RoutingRuleError('unknown_field');
  }
}

/** What the conditions name and the members a rule assigns to must belong to this workspace. */
async function assertReferences(tx: TenantTransaction, accountId: string, input: RoutingRuleInput, fieldsKept = false): Promise<void> {
  await assertConditionReferences(tx, accountId, input.conditions, fieldsKept);
  if (input.assign_to.mode === 'team') {
    if (!(await teamExists(tx, accountId, input.assign_to.team_id))) throw new RoutingRuleError('unknown_team');
    return;
  }
  const members = ruleMembers(input.assign_to);
  if ((await eligibleMembers(tx, accountId, members)).size !== members.length) throw new RoutingRuleError('unknown_member');
}

export async function listRoutingRules(tenant: TenantContext): Promise<RoutingRule[]> {
  const mask = await resolvePhoneMask(tenant);
  return (await withTenant(tenant, (tx) => selectRules(tx, tenant.accountId))).map((row) => maskRule(toRule(row), mask));
}

export async function createRoutingRule(tenant: TenantContext, input: RoutingRuleInput): Promise<RoutingRule> {
  if (await resolvePhoneMask(tenant)) unmaskedConditions(input.conditions, null);
  return withTenant(tenant, async (tx) => {
    // Serialises concurrent creates so the count and the next position hold.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`routing_rules:${tenant.accountId}`}, 0))`;
    const existing = await tx.$queryRaw<{ n: number; next: number }[]>`SELECT count(*)::int AS n, COALESCE(max(position)+1,0)::int AS next
      FROM routing_rules WHERE account_id=${tenant.accountId}::uuid`;
    if ((existing[0]?.n ?? 0) >= MAX_ROUTING_RULES) throw new RoutingRuleError('limit', 409);
    await assertReferences(tx, tenant.accountId, input);
    const rows = await tx.$queryRaw<RuleRow[]>`INSERT INTO routing_rules(account_id,name,position,enabled,conditions,assign_to,reassign_after_minutes)
      VALUES(${tenant.accountId}::uuid,${input.name},${existing[0]?.next ?? 0},${input.enabled},${JSON.stringify(input.conditions)}::jsonb,
        ${JSON.stringify(input.assign_to)}::jsonb,${input.reassign_after_minutes})
      RETURNING id::text AS id,name,position,enabled,conditions,assign_to,reassign_after_minutes,created_at,updated_at`;
    return toRule(rows[0]);
  });
}

export async function updateRoutingRule(tenant: TenantContext, id: string, input: RoutingRuleInput): Promise<RoutingRule> {
  if (!isUuid(id)) throw new RoutingRuleError('not_found', 404);
  const mask = await resolvePhoneMask(tenant);
  return withTenant(tenant, async (tx) => {
    if (mask) {
      const [stored] = await tx.$queryRaw<{ conditions: unknown }[]>`SELECT conditions FROM routing_rules
        WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
      if (!stored) throw new RoutingRuleError('not_found', 404);
      input = { ...input, conditions: unmaskedConditions(input.conditions, parseConditions(stored.conditions, true, true, true, true)) };
    }
    // While the switch is off a rule keeps the contact conditions it has, so it can still be renamed or turned off; new
    // or changed ones are refused. A custom field deleted since is no obstacle: the sheet cannot remove the condition.
    // The condition on the lead temperature (v3.4-a) the same way, with its own switches.
    const fieldsKept = !routingV2Enabled() && !!input.conditions.contact_fields?.length;
    const leadKept = !leadRoutingEnabled() && !!input.conditions.lead_temperature;
    if (fieldsKept || leadKept) {
      const [stored] = await tx.$queryRaw<{ conditions: unknown }[]>`SELECT conditions FROM routing_rules
        WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
      if (!stored) throw new RoutingRuleError('not_found', 404);
      const kept = parseConditions(stored.conditions, true, true, true, true);
      if (fieldsKept && JSON.stringify(kept?.contact_fields) !== JSON.stringify(input.conditions.contact_fields)) throw new RoutingRuleError('invalid_conditions');
      if (leadKept && kept?.lead_temperature !== input.conditions.lead_temperature) throw new RoutingRuleError('invalid_conditions');
    }
    await assertReferences(tx, tenant.accountId, input, fieldsKept);
    const rows = await tx.$queryRaw<RuleRow[]>`UPDATE routing_rules SET name=${input.name},enabled=${input.enabled},
        conditions=${JSON.stringify(input.conditions)}::jsonb,assign_to=${JSON.stringify(input.assign_to)}::jsonb,
        reassign_after_minutes=${input.reassign_after_minutes}
      WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid
      RETURNING id::text AS id,name,position,enabled,conditions,assign_to,reassign_after_minutes,created_at,updated_at`;
    if (!rows.length) throw new RoutingRuleError('not_found', 404);
    return maskRule(toRule(rows[0]), mask);
  });
}

export async function deleteRoutingRule(tenant: TenantContext, id: string): Promise<void> {
  if (!isUuid(id)) throw new RoutingRuleError('not_found', 404);
  const deleted = await withTenant(tenant, (tx) => tx.$executeRaw`DELETE FROM routing_rules
    WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid`);
  if (!deleted) throw new RoutingRuleError('not_found', 404);
}

export function parseRuleOrder(body: unknown): string[] {
  const ids = isObject(body) ? uuidList(body.ids, MAX_ROUTING_RULES) : null;
  if (!ids || !ids.length || ids.length !== (body as { ids: unknown[] }).ids.length) throw new RoutingRuleError('invalid_order');
  return ids;
}

/** Sets positions 0..n-1 in the given order; the list must name every rule exactly once. */
export async function reorderRoutingRules(tenant: TenantContext, ids: string[]): Promise<RoutingRule[]> {
  const mask = await resolvePhoneMask(tenant);
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`routing_rules:${tenant.accountId}`}, 0))`;
    const current = await selectRules(tx, tenant.accountId);
    const known = new Set(current.map((row) => row.id.toLowerCase()));
    if (ids.length !== known.size || !ids.every((id) => known.has(id))) throw new RoutingRuleError('invalid_order');
    await tx.$executeRaw`UPDATE routing_rules r SET position=o.ord-1
      FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS o(id,ord)
      WHERE r.account_id=${tenant.accountId}::uuid AND r.id=o.id AND r.position<>o.ord-1`;
    return (await selectRules(tx, tenant.accountId)).map((row) => maskRule(toRule(row), mask));
  });
}

// ---------------------------------------------------------------- worker routing

/**
 * Who `pickRoutingRule` chose: by a routing rule (mode 'rules', the behaviour
 * before Stage 5), or by the even spread over online agents (mode 'basic'),
 * which has no rule and never reassigns.
 */
export type RouteResult =
  | { ruleId: string; assignee: string; reassignAfterMinutes: number | null }
  | { ruleId: null; assignee: string; reassignAfterMinutes: null };

// ---------------------------------------------------------------- Stage 5: assignment mode and capacity

/** member_presence rows older than this read as offline (src/lib/presence.ts OFFLINE_AFTER_MS). */
const ONLINE_WITHIN_SECONDS = 75;

/** Whether a member with `open` open conversations may take another under `max` (null: no limit). */
export function hasCapacity(open: number, max: number | null): boolean {
  return max === null || open < max;
}

/**
 * The next member after `last` in `ordered` (a stable order, wrapping) who is
 * in `eligible`, or null when none is. The 'basic' mode's even spread.
 */
export function nextInRotation(ordered: readonly string[], eligible: ReadonlySet<string>, last: string | null): string | null {
  const list = ordered.filter((id) => eligible.has(id));
  if (!list.length) return null;
  return (last ? list.find((id) => id > last.toLowerCase()) : undefined) ?? list[0];
}

/** The workspace's automatic assignment mode; a workspace without settings uses 'rules'. */
export async function readAssignMode(tx: TenantTransaction, accountId: string): Promise<AutoAssignMode> {
  const rows = await tx.$queryRaw<{ mode: string }[]>`SELECT auto_assign_mode AS mode FROM workspace_inbox_settings
    WHERE account_id=${accountId}::uuid`;
  const mode = rows[0]?.mode;
  return (AUTO_ASSIGN_MODES as readonly string[]).includes(mode ?? '') ? (mode as AutoAssignMode) : 'rules';
}

// ---------------------------------------------------------------- ie-c: assignment by workload

export const workloadRoutingEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.ROUTING_WORKLOAD_ENABLED === 'true';

/** How several members share chats. Always 'round_robin', without a query, while the switch is off. */
export async function readAssignMethod(tx: TenantTransaction, accountId: string): Promise<AutoAssignMethod> {
  if (!workloadRoutingEnabled()) return 'round_robin';
  const rows = await tx.$queryRaw<{ method: string }[]>`SELECT auto_assign_method AS method FROM workspace_inbox_settings
    WHERE account_id=${accountId}::uuid`;
  return rows[0]?.method === 'fewest_open' ? 'fewest_open' : 'round_robin';
}

/**
 * Held until the caller commits, so two rules sharing members, or two hand-offs, never count the same open chats and choose the same
 * member. Taken before any rule or cursor row (and after the conversation row), so it cannot deadlock with them.
 */
export const lockWorkload = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`routing_workload:${accountId}`}, 0))`;

/** Each member's open chats, counted as withinCapacity does (any status but closed, no spam); 0 without any. */
export async function openCounts(tx: TenantTransaction, accountId: string, ids: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map(ids.map((id) => [id.toLowerCase(), 0]));
  if (!counts.size) return counts;
  const rows = await tx.$queryRaw<{ user_id: string; open: number }[]>`
    SELECT c.assigned_agent_id::text AS user_id, count(*)::int AS open FROM conversations c
    WHERE c.account_id=${accountId}::uuid AND c.assigned_agent_id=ANY(${[...counts.keys()]}::uuid[]) AND c.status <> 'closed' ${notSpamSql('c')}
    GROUP BY c.assigned_agent_id`;
  for (const row of rows) counts.set(row.user_id.toLowerCase(), row.open);
  return counts;
}

/** The list starting after `last`, wrapping; as it is when `last` is null or not on it. */
export function rotationAfter(all: readonly string[], last: string | null): string[] {
  const at = last ? all.indexOf(last.toLowerCase()) + 1 : 0;
  return [...all.slice(at), ...all.slice(0, at)];
}

/** The member with the fewest open chats; the first one in the given order among equals. */
export function fewestOpen(inTieOrder: readonly string[], open: ReadonlyMap<string, number>): string | null {
  let best: string | null = null;
  for (const id of inTieOrder)
    if (best === null || (open.get(id) ?? 0) < (open.get(best) ?? 0)) best = id;
  return best;
}

/**
 * `members` without those at their max_open_conversations (open: any status
 * but closed). Members without a limit always stay.
 */
export async function withinCapacity(tx: TenantTransaction, accountId: string, members: ReadonlySet<string>): Promise<Set<string>> {
  const ids = [...members];
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ user_id: string; open: number; max: number | null }[]>`
    SELECT m.user_id::text AS user_id, m.max_open_conversations AS max,
      CASE WHEN m.max_open_conversations IS NULL THEN 0 ELSE (SELECT count(*)::int FROM conversations c
        WHERE c.account_id=m.account_id AND c.assigned_agent_id=m.user_id AND c.status <> 'closed' ${notSpamSql('c')}) END AS open
    FROM account_memberships m
    WHERE m.account_id=${accountId}::uuid AND m.user_id=ANY(${ids}::uuid[])`;
  const room = new Set(rows.filter((row) => hasCapacity(row.open, row.max)).map((row) => row.user_id.toLowerCase()));
  return new Set(ids.filter((id) => room.has(id.toLowerCase())));
}

/**
 * The owners, admins and agents who are online now, with access to the chat's channel and on shift at `at`: `ordered` is
 * everybody online by id, `available` those of them who may take the chat. Automatic assignment and the holding reply (A04 237).
 */
export async function onlineMembers(tx: TenantTransaction, accountId: string, conversation: ConversationChannelRef,
  at: Date): Promise<{ ordered: string[]; available: Set<string> }> {
  const online = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT m.user_id::text AS user_id FROM account_memberships m
    JOIN member_presence p ON p.account_id=m.account_id AND p.user_id=m.user_id
    WHERE m.account_id=${accountId}::uuid AND m.role IN ('owner','admin','agent')
      AND p.status='online' AND p.last_seen_at > now() - make_interval(secs => ${ONLINE_WITHIN_SECONDS})
      ${agentStatusV2Enabled() ? Prisma.sql`AND NOT p.manual_busy` : Prisma.empty}
    ORDER BY m.user_id::text`;
  const ordered = online.map((row) => row.user_id.toLowerCase());
  // A member limited to other channels is skipped (per-channel team access).
  return { ordered, available: await onShift(tx, accountId, await membersWithChannelAccess(tx, accountId, ordered, conversation), at) };
}

/**
 * 'basic' mode: the next online owner, admin or agent with room, in a stable
 * rotation kept in the workspace's round-robin cursor (assignment_cursors, the
 * one round-robin automations use). Runs in the inbound's worker transaction
 * (applyInboundLifecycle; the cursor is worker-only by RLS and grants), and
 * locks the cursor so concurrent inbounds advance it one step each. With
 * 'fewest_open' the caller holds lockWorkload, so the previous assignment is
 * already in the count.
 */
async function pickBasicAssignee(tx: TenantTransaction, accountId: string, conversation: ConversationChannelRef,
  method: AutoAssignMethod, at: Date): Promise<string | null> {
  const { ordered, available } = await onlineMembers(tx, accountId, conversation, at);
  const eligible = await withinCapacity(tx, accountId, available);
  if (!eligible.size) return null;
  await tx.$executeRaw`INSERT INTO assignment_cursors(account_id) VALUES (${accountId}::uuid) ON CONFLICT (account_id) DO NOTHING`;
  const [cursor] = await tx.$queryRaw<{ last_user_id: string | null }[]>`
    SELECT last_user_id::text AS last_user_id FROM assignment_cursors WHERE account_id=${accountId}::uuid FOR UPDATE`;
  const last = cursor?.last_user_id?.toLowerCase() ?? null;
  const next = method === 'fewest_open'
    // `ordered` is sorted: the members after the last one first, as nextInRotation walks it.
    ? fewestOpen([...ordered.filter((id) => !last || id > last), ...ordered.filter((id) => last && id <= last)].filter((id) => eligible.has(id)),
      await openCounts(tx, accountId, [...eligible]))
    : nextInRotation(ordered, eligible, last);
  if (next)
    await tx.$executeRaw`UPDATE assignment_cursors SET last_user_id=${next}::uuid WHERE account_id=${accountId}::uuid`;
  return next;
}

/** The contact's fields and the named custom fields that still exist; undefined when the contact is not in this workspace. */
async function loadContactFacts(tx: TenantTransaction, accountId: string, contactId: string, fieldIds: string[]): Promise<ContactFacts | undefined> {
  const [fields] = await tx.$queryRaw<ContactFacts['fields'][]>`SELECT name,email,company,city,phone FROM contacts
    WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
  if (!fields) return undefined;
  const custom = fieldIds.length ? await tx.$queryRaw<{ id: string; value: string | null }[]>`SELECT f.id::text AS id,v.value FROM custom_fields f
    LEFT JOIN contact_custom_values v ON v.account_id=f.account_id AND v.custom_field_id=f.id AND v.contact_id=${contactId}::uuid
    WHERE f.account_id=${accountId}::uuid AND f.id=ANY(${fieldIds}::uuid[])` : [];
  return { fields, custom: new Map(custom.map((row) => [row.id.toLowerCase(), row.value])) };
}

/** The context with the contact's fields, read once and only when one of the rules asks about them. */
export async function withContactFacts(tx: TenantTransaction, accountId: string, context: RoutingContext, rules: readonly RoutingConditions[]): Promise<RoutingContext> {
  if (!isUuid(context.contactId) || !rules.some((conditions) => conditions.contact_fields?.length)) return context;
  return { ...context, contact: await loadContactFacts(tx, accountId, context.contactId, [...new Set(rules.flatMap(customFieldIds))]) };
}

/** The context with the contact's lead score, read only when a rule asks for it: the newest current assessment, as the badge shows it (contacts/bulk.ts). */
async function withLeadScore(tx: TenantTransaction, accountId: string, context: RoutingContext, rules: readonly RoutingConditions[]): Promise<RoutingContext> {
  if (context.leadScore !== undefined || !isUuid(context.contactId) || !rules.some((conditions) => conditions.lead_temperature)) return context;
  const [row] = await tx.$queryRaw<{ score: number | null }[]>`SELECT lead_score::int AS score FROM ai_assessments
    WHERE account_id=${accountId}::uuid AND contact_id=${context.contactId}::uuid AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1`;
  return { ...context, leadScore: row?.score ?? null };
}

/**
 * Picks an assignee for an unassigned conversation from the enabled rules in
 * position order. `at` is the time of the pick (shifts). Runs in the worker's tenant transaction; the caller writes
 * the assignment. Locks the winning rule row so concurrent inbounds advance a
 * round robin one step each. `leadOnly` (v3.4-a): only the rules on the lead temperature, and nobody unless the workspace assigns by rules.
 */
export async function pickRoutingRule(
  tx: TenantTransaction,
  accountId: string,
  context: RoutingContext,
  at: Date = new Date(),
  leadOnly = false,
): Promise<RouteResult | null> {
  // Stage 5: 'off' assigns nothing; 'basic' spreads over online agents; 'rules' (the default) is below.
  const mode = await readAssignMode(tx, accountId);
  if (mode === 'off' || (leadOnly && mode !== 'rules')) return null;
  const method = await readAssignMethod(tx, accountId);
  if (method === 'fewest_open') await lockWorkload(tx, accountId);
  if (mode === 'basic') {
    const assignee = await pickBasicAssignee(tx, accountId, channelRef(context), method, at);
    return assignee ? { ruleId: null, assignee, reassignAfterMinutes: null } : null;
  }
  const rows = await tx.$queryRaw<{ id: string; conditions: unknown; assign_to: unknown; reassign_after_minutes: number | null }[]>`
    SELECT id::text AS id,conditions,assign_to,reassign_after_minutes FROM routing_rules
    WHERE account_id=${accountId}::uuid AND enabled ORDER BY position,created_at,id LIMIT ${MAX_ROUTING_RULES}`;
  const rules = rows.map((rule) => ({ rule, parsed: readRule(rule) }));
  // v3.0-d: rules on contact fields.
  if (routingV2Enabled()) context = await withContactFacts(tx, accountId, context, rules.flatMap(({ parsed }) => (parsed ? [parsed.conditions] : [])));
  // v3.4-a: rules on the lead temperature. Switched off, a score the caller gave does not count either.
  context = leadRoutingEnabled()
    ? await withLeadScore(tx, accountId, context, rules.flatMap(({ parsed }) => (parsed ? [parsed.conditions] : []))) : { ...context, leadScore: null };
  for (const { rule, parsed } of rules) {
    if (leadOnly && !parsed?.conditions.lead_temperature) continue;
    if (!parsed || !ruleMatches(parsed.conditions, context)) continue;
    const locked = await tx.$queryRaw<{ last: string | null }[]>`SELECT round_robin_last_user_id::text AS last FROM routing_rules
      WHERE account_id=${accountId}::uuid AND id=${rule.id}::uuid AND enabled FOR UPDATE`;
    if (!locked.length) continue;
    // An agent at their max_open_conversations, limited to other channels, Away, Busy or off shift is skipped; if none is left the rule falls through.
    const { assignTo, eligible } = await eligibleForAssignTo(tx, accountId, parsed.assignTo, channelRef(context), at);
    // Counted under lockWorkload: the assignment made before this one is committed.
    const assignee = method === 'fewest_open' && assignTo.mode === 'round_robin'
      ? fewestOpen(rotationAfter(assignTo.user_ids, locked[0].last).filter((id) => eligible.has(id)), await openCounts(tx, accountId, [...eligible]))
      : pickAssignee(assignTo, eligible, locked[0].last);
    // A matching rule whose members all left (or whose team is empty or gone) falls through to the next rule.
    if (!assignee) continue;
    if (assignTo.mode === 'round_robin')
      await tx.$executeRaw`UPDATE routing_rules SET round_robin_last_user_id=${assignee}::uuid
        WHERE account_id=${accountId}::uuid AND id=${rule.id}::uuid`;
    return { ruleId: rule.id, assignee, reassignAfterMinutes: rule.reassign_after_minutes };
  }
  return null;
}

// ---------------------------------------------------------------- reassignment

export const REASSIGN_JOB = 'inbox.reassign';
/** Hand-offs per conversation cycle before it stays with the last member. */
export const MAX_REASSIGNS = 10;

export interface ReassignPayload {
  conversationId: string;
  ruleId: string;
  /** The member it was given to; the job does nothing if that changed. */
  assignee: string;
  /** conversations.reopened_count when it was assigned. */
  cycle: number;
  attempt: number;
  /** When it was given to `assignee` (database clock, ISO): a member's reply from then on answers it. */
  assignedAt: string;
}

/**
 * Queue the check that hands the conversation on if it is still unanswered at
 * `runAt`. Inserted in the caller's worker transaction, so it commits with the
 * assignment; the dedupe key makes a replay a no-op.
 */
export async function queueReassign(tx: TenantTransaction, input: ReassignPayload & { accountId: string; runAt: Date }): Promise<void> {
  const payload: ReassignPayload = {
    conversationId: input.conversationId, ruleId: input.ruleId, assignee: input.assignee, cycle: input.cycle, attempt: input.attempt,
    assignedAt: input.assignedAt,
  };
  // Per assignment: a later routing in the same cycle (after an unassign) queues its own check.
  const dedupeKey = `inbox-reassign:${input.conversationId}:${input.cycle}:${input.attempt}:${Date.parse(input.assignedAt)}`;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
    VALUES(${REASSIGN_JOB},${input.accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey},${input.runAt},3)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

export function parseReassignPayload(payload: Record<string, unknown>): ReassignPayload {
  const { conversationId, ruleId, assignee, cycle, attempt, assignedAt } = payload;
  if (!isUuid(conversationId) || !isUuid(ruleId) || !isUuid(assignee) || !Number.isInteger(cycle) || (cycle as number) < 0
    || !Number.isInteger(attempt) || (attempt as number) < 0 || typeof assignedAt !== 'string' || assignedAt.length > 40
    || !Number.isFinite(Date.parse(assignedAt))) throw new Error('Invalid reassign job contract');
  return {
    conversationId, ruleId, assignee: assignee.toLowerCase(), cycle: cycle as number, attempt: attempt as number,
    assignedAt: new Date(assignedAt).toISOString(),
  };
}

export type ReassignOutcome = 'reassigned' | 'stale' | 'rule_off' | 'no_member';

/**
 * Worker: if the conversation is still with `assignee`, open, in the same
 * cycle and no member has replied since it was assigned, give it to the next
 * eligible member on the rule (the assignment trigger notifies them) and queue
 * the next check. A reply from before the assignment (an earlier hand-off in
 * the same cycle) does not count, so first_responded_at is not the test.
 */
export async function runReassign(accountId: string, raw: Record<string, unknown>, now: Date = new Date()): Promise<ReassignOutcome> {
  const job = parseReassignPayload(raw);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const conversation = await tx.$queryRaw<({ status: string; assigned_agent_id: string | null; reopened_count: number; answered: boolean } & ConversationChannelRef)[]>`
      SELECT c.status,c.assigned_agent_id::text AS assigned_agent_id,c.reopened_count,c.channel,
        c.whatsapp_config_id::text AS whatsapp_config_id,c.instagram_account_id::text AS instagram_account_id,c.messenger_page_id::text AS messenger_page_id,
        EXISTS(SELECT 1 FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
          AND m.sender_type='agent' AND m.created_at >= ${new Date(job.assignedAt)}) AS answered
      FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.id=${job.conversationId}::uuid ${notSpamSql('c')} FOR UPDATE OF c`;
    const row = conversation[0];
    if (!row || row.status === 'closed' || row.answered || row.reopened_count !== job.cycle
      || row.assigned_agent_id?.toLowerCase() !== job.assignee) return 'stale';
    const rules = await tx.$queryRaw<{ conditions: unknown; assign_to: unknown; enabled: boolean; reassign_after_minutes: number | null }[]>`
      SELECT conditions,assign_to,enabled,reassign_after_minutes FROM routing_rules
      WHERE account_id=${accountId}::uuid AND id=${job.ruleId}::uuid`;
    const rule = rules[0];
    const parsed = rule ? readRule(rule) : null;
    if (!rule || !parsed || !rule.enabled || !rule.reassign_after_minutes) return 'rule_off';
    // Rules hand conversations on only while the workspace assigns by rules.
    if ((await readAssignMode(tx, accountId)) !== 'rules') return 'rule_off';
    const assignTo = await resolveAssignTo(tx, accountId, parsed.assignTo);
    const byWorkload = assignTo.mode === 'round_robin' && (await readAssignMethod(tx, accountId)) === 'fewest_open';
    if (byWorkload) await lockWorkload(tx, accountId);
    // A member who switched to Away (D2) or Busy, or is off shift (v3.0-d), is not handed the chat.
    const eligible = await onShift(tx, accountId, await withinCapacity(tx, accountId, await withoutAway(tx, accountId,
      await membersWithChannelAccess(tx, accountId, await eligibleMembers(tx, accountId, ruleMembers(assignTo)), row))), now);
    const next = byWorkload && assignTo.mode === 'round_robin'
      ? fewestOpen(rotationAfter(assignTo.user_ids, job.assignee).filter((id) => id !== job.assignee && eligible.has(id)),
        await openCounts(tx, accountId, [...eligible]))
      : nextReassignee(assignTo, eligible, job.assignee);
    if (!next) return 'no_member';
    const assigned = await tx.$queryRaw<{ at: Date }[]>`UPDATE conversations SET assigned_agent_id=${next}::uuid
      WHERE account_id=${accountId}::uuid AND id=${job.conversationId}::uuid RETURNING now() AS at`;
    await ownerFromAssignment(tx, { accountId }, [job.conversationId], next);
    if (job.attempt + 1 < MAX_REASSIGNS)
      await queueReassign(tx, {
        accountId, conversationId: job.conversationId, ruleId: job.ruleId, assignee: next, cycle: job.cycle, attempt: job.attempt + 1,
        assignedAt: assigned[0].at.toISOString(),
        runAt: new Date(now.getTime() + rule.reassign_after_minutes * 60_000),
      });
    return 'reassigned';
  }, getWorkerPrisma());
}

// ---------------------------------------------------------------- Stage 5: agent capacity (admin)

/** account_memberships.max_open_conversations upper bound (the column's check); null is no limit. */
export const MAX_OPEN_CONVERSATIONS_LIMIT = 1000;

export interface MemberCapacity {
  user_id: string;
  max_open_conversations: number | null;
  open_conversations: number;
}

/** Validates `{ max_open_conversations: 1..1000 | null }`; throws RoutingRuleError('invalid_capacity'). */
export function parseCapacityInput(body: unknown): number | null {
  if (!isObject(body) || !Object.hasOwn(body, 'max_open_conversations')) throw new RoutingRuleError('invalid_capacity');
  const value = body.max_open_conversations;
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_OPEN_CONVERSATIONS_LIMIT)
    throw new RoutingRuleError('invalid_capacity');
  return value as number;
}

/** One member's limit and current open conversations; another workspace's member is 404. */
export async function getMemberCapacity(tenant: TenantContext, userId: string): Promise<MemberCapacity> {
  if (!isUuid(userId)) throw new RoutingRuleError('not_found', 404);
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<MemberCapacity[]>`
    SELECT m.user_id::text AS user_id, m.max_open_conversations,
      (SELECT count(*)::int FROM conversations c WHERE c.account_id=m.account_id AND c.assigned_agent_id=m.user_id
        AND c.status <> 'closed' ${notSpamSql('c')}) AS open_conversations
    FROM account_memberships m WHERE m.account_id=${tenant.accountId}::uuid AND m.user_id=${userId}::uuid`);
  if (!rows[0]) throw new RoutingRuleError('not_found', 404);
  return rows[0];
}

/**
 * Sets a member's limit (admins, as themselves: the column grant and the
 * admin update policy on account_memberships). Another workspace's member is 404.
 */
export async function setMemberCapacity(tenant: TenantContext, userId: string, max: number | null): Promise<MemberCapacity> {
  if (!isUuid(userId)) throw new RoutingRuleError('not_found', 404);
  const updated = await withTenant(tenant, async (tx) => {
    if (tenant.role !== 'owner' && (await hasAdminCustomRole(tx, tenant.accountId, userId))) throw new RoutingRuleError('owner_only', 403);
    return tx.$executeRaw`UPDATE account_memberships SET max_open_conversations=${max}::integer
      WHERE account_id=${tenant.accountId}::uuid AND user_id=${userId}::uuid`;
  });
  if (!updated) throw new RoutingRuleError('not_found', 404);
  return getMemberCapacity(tenant, userId);
}
