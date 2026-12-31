// Stage 5 (5G): goal-driven AI. An ai_reply step with `goals` (and the
// workspace's Instagram AI auto-reply with `instagram_goals`) works through up
// to three goals in order:
//
//   share_link       the AI shares one link when the person shows interest;
//                    met once a sent answer contains it
//   grow_followers   the AI invites the person to follow the account; met when
//                    the stored follow fact (contact_channel_identities) is true
//   capture_lead     the AI asks for the chosen details; answers are extracted
//                    by one model call per customer message, accepted only with
//                    high confidence and when they pass the existing input
//                    formats, then written through lib/contacts/field-write.ts.
//                    On refusal: hand off to a person, or give the goal up.
//
// v3.4-b (AI_CONTACT_DETAILS_V2_ENABLED): the same call also says which of the
// contact's tags an admin marked "AI may remove" should go, by the "when" line
// of each. It then also runs when no detail is asked for; without a marked tag
// nothing changes. Only a marked tag the contact has is ever taken off.
//
// Every AI message goes through runFlowAiReply (the AI gate, the plan budget,
// handoff keywords, sensitive topics, output guards and the channel sender with
// the window re-checked under an outbound intent). The extraction runs under
// its own outbound intent keyed by the inbound message, so a retry neither
// calls the model again nor writes twice. State lives in run variables
// (ai_goal_*). Prompts, answers and extracted values are never logged: log
// lines carry reason codes and field ids only.

import { z } from 'zod';
import { databaseAdmin } from './admin-client';
import { loadAiConfig } from './config';
import { chatTokenEstimate, failAi, reserveAi, settleAi } from './budget';
import { generateReply } from './generate';
import { logAiEvent } from './log';
import { usageLog } from './usage';
import { redactForProvider } from './safety/redact';
import { delimitUntrusted } from './safety/untrusted';
import { parseJsonObject } from './task';
import { runFlowAiReply, type FlowAiOutcome } from './flow-reply';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { normalizeCollectedInput } from '@/lib/flows/input-validation';
import { writeContactField } from '@/lib/contacts/field-write';
import { removeContactTag } from '@/lib/contacts/tag-write';
import { aiContactDetailsEnabled } from './contact-details-flag';
import { fieldChoices, fieldType, normalizeFieldValue, type TypedField } from '@/lib/contacts/custom-field-types';
import type { AiGoal, AiReplyNodeConfig, FlowNodeRow, FlowRunRow, ParsedInbound } from '@/lib/flows/types';
import {
  advanceGoals, autoReplyGoalInstructions, autoReplyGoalsProblem, customFieldId, effectiveGoals, GOAL_MAX_TURNS, goalInstructions, goalStateVars, leadVar, missingLeadFields, parseGoals,
  readGoalState, type GoalFacts,
} from './goal-rules';

export * from './goal-rules';

export type GoalTurnResult =
  /** AI is off, out of budget or not configured: the step follows its handoff port. */
  | { outcome: 'unavailable' }
  /** Nothing to answer yet (no_message_yet): the step waits for the first message. */
  | { outcome: 'waiting' }
  /** A reply was sent; the step waits for the next message. `vars` are written to the run. */
  | { outcome: 'continue'; vars?: Record<string, string> }
  /** Every goal is met or given up: the step follows `finish_next`. */
  | { outcome: 'finished'; vars?: Record<string, string> }
  /** The person refused a capture_lead goal set to hand off, or the AI asked for a person. */
  | { outcome: 'handoff' };

/** An extracted value is used only at or above this confidence. */
export const EXTRACTION_MIN_CONFIDENCE = 0.8;
const EXTRACTION_TIMEOUT_MS = 8_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXT_FIELD_MAX = 100;
const CUSTOM_VALUE_MAX = 255;

// ---------------------------------------------------------------------------
// Lead extraction

const Extraction = z.object({
  values: z.record(z.string(), z.unknown()).optional(),
  confidence: z.record(z.string(), z.unknown()).optional(),
  refused: z.boolean().optional(),
  // A broken list takes no tag off; the details in the same answer still count.
  remove_tags: z.array(z.unknown()).optional().catch(undefined),
});

export interface ExtractionResult {
  /** Accepted values by lead field (already validated). */
  values: Record<string, string>;
  refused: boolean;
}

/**
 * Keeps an extracted value only with confidence at or above
 * `minConfidence` and when it passes its input format: email and
 * phone use the Ask Question formats; name, company and custom fields are one
 * line of plain text without links.
 */
export async function acceptExtracted(raw: unknown, fields: readonly string[], minConfidence = EXTRACTION_MIN_CONFIDENCE): Promise<ExtractionResult> {
  const parsed = Extraction.safeParse(raw);
  if (!parsed.success) return { values: {}, refused: false };
  const values: Record<string, string> = {};
  for (const field of fields) {
    const value = parsed.data.values?.[field];
    const confidence = parsed.data.confidence?.[field];
    if (typeof value !== 'string' || typeof confidence !== 'number' || !(confidence >= minConfidence)) continue;
    const accepted = await validLeadValue(field, value);
    if (accepted !== null) values[field] = accepted;
  }
  return { values, refused: parsed.data.refused === true && Object.keys(values).length === 0 };
}

/** A tag of the contact the AI may take off, and when (tags.ai_remove_when). */
export interface MarkedTag { id: string; when: string }
const MAX_MARKED_TAGS = 10;

/** The ids of the marked tags the answer takes off with confidence. The model only knows them as t1, t2, ...; anything else is ignored. */
export function acceptTagRemovals(raw: unknown, tags: readonly MarkedTag[]): string[] {
  const parsed = Extraction.safeParse(raw);
  if (!parsed.success) return [];
  const { remove_tags: picked = [], confidence = {} } = parsed.data;
  return tags.filter((_, i) => picked.includes(`t${i + 1}`) && typeof confidence[`t${i + 1}`] === 'number'
    && (confidence[`t${i + 1}`] as number) >= EXTRACTION_MIN_CONFIDENCE).map((tag) => tag.id);
}

export async function validLeadValue(field: string, raw: string): Promise<string | null> {
  const value = raw.trim();
  if (field === 'email') return normalizeCollectedInput(value.toLowerCase(), { validation: 'email' });
  if (field === 'phone') return normalizeCollectedInput(value.replace(/[\s().-]/g, ''), { validation: 'phone' });
  const max = field.startsWith('custom:') ? CUSTOM_VALUE_MAX : TEXT_FIELD_MAX;
  if (!value || value.length > max || /[\r\n]/.test(value) || /(https?:\/\/|www\.)/i.test(value)) return null;
  return value;
}

function extractionPrompt(asked: readonly string[], fields: readonly string[], labels: Record<string, string>, instruction: string,
  tags: readonly MarkedTag[]): string {
  const tagLines = tags.length ? [
    `The business put labels on this customer and says when each may be taken off (key: when): ${tags.map((t, i) => `t${i + 1}: ${t.when.replace(/[\r\n]+/g, ' ')}`).join('; ')}.`,
    'Add "remove_tags": [keys] with only the labels this message itself clearly gives that reason for, and give each key its number in "confidence". When in doubt, leave it out.',
  ] : [];
  if (!asked.length) return [
    'You read one customer message and decide which labels it gives a reason to take off. Use only what the message states.',
    ...tagLines,
    'Reply with one JSON object only: {"remove_tags": [key], "confidence": {key: number between 0 and 1}}.',
    instruction,
  ].join('\n');
  return [
    'You read one customer message and pull out details the business asked for. Use only what the message states.',
    `The business asked for: ${asked.map((f) => labels[f] ?? f).join(', ')}.`,
    fields.length ? `Keys to extract (key: meaning): ${fields.map((f) => `${f}: ${labels[f] ?? f}`).join('; ')}.` : 'There are no keys to extract; values stays empty.',
    'Reply with one JSON object only: {"values": {key: string}, "confidence": {key: number between 0 and 1}, "refused": boolean}.',
    'Leave out keys the message does not state. Set "refused" to true only when the person clearly declines to share the details.',
    ...tagLines,
    instruction,
  ].join('\n');
}

/**
 * Email addresses and phone numbers are read from the message without a model
 * (they are masked before any text leaves for the provider): the first one
 * that passes its input format and is not one to `skip`.
 */
export async function extractContactPoints(text: string, fields: readonly string[],
  skip: (value: string) => boolean = () => false): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  if (fields.includes('email')) {
    for (const m of text.match(/[^\s@<>()[\],;:"']+@[^\s@<>()[\],;:"']+\.[^\s@<>()[\],;:"']+/g) ?? []) {
      const v = await validLeadValue('email', m.replace(/[.!?]+$/, ''));
      if (v && !skip(v)) { values.email = v; break; }
    }
  }
  if (fields.includes('phone')) {
    for (const m of text.match(/\+?\d[\d\s().-]{6,18}\d/g) ?? []) {
      const v = await validLeadValue('phone', m);
      if (v && !skip(v)) { values.phone = v; break; }
    }
  }
  return values;
}

/** Stored by the extraction intent: which fields were found and which tags go (ids), never what the customer said. Rows from before 2026-12-26 hold `values`. */
interface StoredExtraction { fields?: string[]; values?: Record<string, string>; refused?: boolean; tags?: string[] }

/** Where a lead is captured: the workspace, the conversation and a stable key of the step or auto-reply. */
interface LeadScope { accountId: string; conversationId: string; contactId: string; key: string }

async function extractLead(scope: LeadScope, messageId: string, text: string, fields: readonly string[],
  { labels, types }: FieldInfo, tags: readonly MarkedTag[]): Promise<(ExtractionResult & { removeTags: string[] }) | null> {
  const accountId = scope.accountId;
  const points = await extractContactPoints(text, fields);
  const modelFields = fields.filter((f) => f !== 'email' && f !== 'phone');
  const nothing = { values: {}, refused: false, removeTags: [] as string[] };
  const askModel = async (): Promise<ExtractionResult & { removeTags: string[] }> => {
    const config = await loadAiConfig(databaseAdmin({ accountId, role: 'owner' }), accountId);
    if (!config) return nothing;
    // Personal data (email, phone, ids) is masked before the text leaves for the provider.
    const delimited = delimitUntrusted([{ source: 'customer', label: 'message', text: redactForProvider(text.slice(0, 2_000)).text }]);
    const systemPrompt = extractionPrompt(fields, modelFields, labels, delimited.instruction, tags);
    const messages = [{ role: 'user' as const, content: delimited.text }];
    let reservation;
    try {
      reservation = await reserveAi(accountId, `goal-extract:${scope.key}:${messageId}`, { site: 'goal_extraction', tokens: chatTokenEstimate(systemPrompt, messages, 300), keySource: config.keySource });
    } catch (error) {
      if (error instanceof PlanLimitError) return nothing;
      throw error;
    }
    let generated: Awaited<ReturnType<typeof generateReply>>;
    try {
      generated = await generateReply({ config, systemPrompt, messages, maxOutputTokens: 300, timeoutMs: EXTRACTION_TIMEOUT_MS });
    } catch (error) {
      await failAi(reservation, error, systemPrompt.length + delimited.text.length);
      logAiEvent({ feature: 'ai_goals', reason: 'extraction_failed', accountId, error });
      return nothing;
    }
    const log = usageLog({
      conversationId: scope.conversationId, mode: 'auto_reply', provider: config.provider, model: config.model, usage: generated.usage,
      estimate: { promptChars: systemPrompt.length + delimited.text.length, outputChars: generated.text.length },
    });
    await settleAi(reservation, { tokens: log.totalTokens, log });
    const answer = parseJsonObject(generated.text);
    return { ...await acceptExtracted(answer, modelFields), removeTags: acceptTagRemovals(answer, tags) };
  };
  try {
    let fresh: Record<string, string> | undefined;
    const stored = await dispatchOnce<StoredExtraction>(accountId, `ai-goal-extract:${scope.key}:${messageId}`, async () => {
      const found = await askModel();
      fresh = found.values;
      return { fields: Object.keys(typedLeadValues(found.values, types)), refused: found.refused, ...(found.removeTags.length ? { tags: found.removeTags } : {}) };
    });
    // A repeated turn: the first one wrote the values to the contact, so they are read from there (one the contact does not take is asked for again).
    const earlier = async () => stored.values ?? Object.fromEntries(Object.entries(stored.fields?.length
      ? await contactLeadValues(accountId, scope.contactId, stored.fields) : {}).filter((e): e is [string, string] => !!e[1]));
    const values = { ...(fresh ?? await earlier()), ...points };
    // Tags are read from the record too, so a repeated turn finishes a removal the first one did not get to.
    return { values, refused: fields.length > 0 && stored.refused === true && Object.keys(values).length === 0, removeTags: stored.tags ?? [] };
  } catch (error) {
    logAiEvent({ feature: 'ai_goals', reason: 'extraction_unavailable', accountId, error });
    // The deterministic part still counts; nothing from the model is used.
    return Object.keys(points).length ? { ...nothing, values: points } : null;
  }
}

// ---------------------------------------------------------------------------
// Database reads and writes (worker role, tenant-scoped)

async function readFacts(accountId: string, conversationId: string): Promise<GoalFacts> {
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ follows_business: boolean | null }[]>`
      SELECT i.follows_business FROM conversations c
      JOIN contact_channel_identities i ON i.account_id=c.account_id AND i.contact_id=c.contact_id
        AND i.instagram_account_id=c.instagram_account_id
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='instagram'
      ORDER BY i.created_at, i.id LIMIT 1`, getWorkerPrisma());
    return { followsBusiness: rows[0]?.follows_business ?? null };
  } catch {
    return { followsBusiness: null };
  }
}

/** Readable names for the lead fields, and the type of each of this workspace's custom fields among them. */
export interface FieldInfo { labels: Record<string, string>; types: Record<string, TypedField> }

/**
 * Readable names for the lead fields: built-in names, and this workspace's
 * custom field names. A number, date or choice custom field's name carries
 * the shape it takes, so the model answers in it (the value is still checked
 * by typedLeadValues).
 */
export async function fieldInfo(accountId: string, fields: readonly string[]): Promise<FieldInfo> {
  const labels: Record<string, string> = { name: 'full name', email: 'email address', phone: 'phone number', company: 'company name' };
  const types: Record<string, TypedField> = {};
  const ids = fields.map(customFieldId).filter((id): id is string => !!id);
  if (!ids.length) return { labels, types };
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string; name: string; field_type: string; field_options: unknown }[]>`
      SELECT id::text AS id, field_name AS name, field_type, field_options FROM custom_fields
      WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[])`, getWorkerPrisma());
    for (const row of rows) {
      const field = `custom:${row.id}`;
      const typed: TypedField = { field_type: row.field_type, field_options: row.field_options };
      const name = row.name.replace(/[\r\n]+/g, ' ').slice(0, 60);
      const kind = fieldType(typed);
      const choices = fieldChoices(typed).slice(0, 20).map((c) => c.replace(/[\r\n]+/g, ' ').slice(0, 40));
      labels[field] = kind === 'number' ? `${name} (a number, digits only)`
        : kind === 'date' ? `${name} (a date as YYYY-MM-DD)`
        : kind === 'choice' ? `${name} (exactly one of: ${choices.join(' | ')})`
        : name;
      types[field] = typed;
    }
  } catch {
    // Unknown labels fall back to the key; unknown types are checked as plain text.
  }
  return { labels, types };
}

/**
 * Row 8 (P3 B5): model output written to a number, date or choice custom
 * field must fit that type. A value that does not is dropped (the goal keeps
 * asking for it) instead of being kept in the run variable while the contact
 * writer refuses it. Text fields and contact fields pass through unchanged
 * (they were already checked by validLeadValue).
 */
export function typedLeadValues(values: Record<string, string>, types: Record<string, TypedField>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(values)) {
    const typed = types[field];
    if (!typed || fieldType(typed) === 'text') { out[field] = value; continue; }
    const normalized = normalizeFieldValue(typed, value);
    if (normalized.ok && normalized.value) out[field] = normalized.value;
  }
  return out;
}

/**
 * Writes accepted values to the run's own contact through field-write (a
 * custom field of another workspace, or a phone or email it refuses, is not
 * written; the value stays in the run variable). Returns the written field ids.
 */
async function writeLead(scope: LeadScope, values: Record<string, string>): Promise<string[]> {
  const db = databaseAdmin({ accountId: scope.accountId, role: 'owner' });
  const written: string[] = [];
  for (const [field, value] of Object.entries(values)) {
    try {
      if (await writeContactField(db, scope.accountId, scope.contactId, field, value)) written.push(field);
    } catch (error) {
      logAiEvent({ feature: 'ai_goals', reason: 'lead_write_failed', accountId: scope.accountId, flags: [field], error });
    }
  }
  return written;
}

/** The contact's tags the AI may take off (v3.4-b); none while the switch is off. Archived tags are left alone: nobody sees their setting. */
async function markedTags(accountId: string, contactId: string): Promise<MarkedTag[]> {
  if (!aiContactDetailsEnabled()) return [];
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<MarkedTag[]>`
      SELECT t.id::text AS id, t.ai_remove_when AS "when" FROM contact_tags ct JOIN tags t ON t.account_id=ct.account_id AND t.id=ct.tag_id
      WHERE ct.account_id=${accountId}::uuid AND ct.contact_id=${contactId}::uuid AND t.ai_may_remove AND t.ai_remove_when IS NOT NULL
        AND t.archived_at IS NULL ORDER BY t.created_at, t.id LIMIT ${MAX_MARKED_TAGS}`, getWorkerPrisma());
  } catch (error) {
    logAiEvent({ feature: 'ai_goals', reason: 'marked_tags_unavailable', accountId, error });
    return [];
  }
}

/** Takes off the tags the customer gave a reason for; each is checked again as it goes. Never stops the turn. */
async function removeTags(scope: LeadScope, tagIds: readonly string[]): Promise<void> {
  const db = databaseAdmin({ accountId: scope.accountId, role: 'owner' });
  for (const tagId of tagIds) {
    try {
      if (await removeContactTag(db, { accountId: scope.accountId, contactId: scope.contactId, tagId, byAi: true }))
        logAiEvent({ feature: 'ai_goals', reason: 'tag_removed', accountId: scope.accountId, flags: [tagId] });
    } catch (error) {
      logAiEvent({ feature: 'ai_goals', reason: 'tag_remove_failed', accountId: scope.accountId, flags: [tagId], error });
    }
  }
}

// ---------------------------------------------------------------------------
// The turn

function messageText(message: ParsedInbound | null): string | null {
  if (!message) return null;
  if (message.kind === 'text') return message.text;
  if (message.kind === 'interactive_reply') return message.reply_title;
  return null;
}

function messageIdOf(message: ParsedInbound | null): string | null {
  return message && typeof (message as { meta_message_id?: unknown }).meta_message_id === 'string'
    ? (message as { meta_message_id: string }).meta_message_id : null;
}

/** One goal turn of an ai_reply step with goals. Never throws. */
export async function runGoalTurn(run: FlowRunRow, node: FlowNodeRow, message: ParsedInbound | null): Promise<GoalTurnResult> {
  try {
    const cfg = node.config as unknown as Partial<AiReplyNodeConfig>;
    if (!run.conversation_id || !run.contact_id || !UUID.test(run.account_id)) return { outcome: 'unavailable' };
    const goals = effectiveGoals(cfg);
    if (!goals.length) return { outcome: 'finished' };

    const vars: Record<string, unknown> = { ...run.vars };
    const out: Record<string, string> = {};
    let state = readGoalState(vars);
    const scope: LeadScope = { accountId: run.account_id, conversationId: run.conversation_id, contactId: run.contact_id, key: run.id };
    const facts = await readFacts(run.account_id, run.conversation_id);
    const messageId = messageIdOf(message);
    const text = messageText(message);

    // The person's answer to a capture_lead goal: extract, validate, write.
    state = advanceGoals(goals, state, vars, facts);
    const current = goals[state.step];
    const lead = current?.type === 'capture_lead' ? current : null;
    const tags = text && messageId ? await markedTags(run.account_id, run.contact_id) : [];
    if ((lead || tags.length) && text && messageId) {
      const missing = lead ? missingLeadFields(lead, vars) : [];
      const info = await fieldInfo(run.account_id, missing);
      const raw = await extractLead(scope, messageId, text, missing, info, tags);
      if (raw) await removeTags(scope, raw.removeTags);
      const extracted = raw && { ...raw, values: typedLeadValues(raw.values, info.types) };
      if (extracted) {
        for (const [field, value] of Object.entries(extracted.values)) {
          vars[leadVar(field)] = value;
          out[leadVar(field)] = value;
        }
        const written = await writeLead(scope, extracted.values);
        if (Object.keys(extracted.values).length)
          logAiEvent({ feature: 'ai_goals', reason: 'lead_captured', accountId: run.account_id, flags: written });
        if (lead && extracted.refused) {
          logAiEvent({ feature: 'ai_goals', reason: 'lead_refused', accountId: run.account_id });
          if (lead.on_refusal === 'handoff') return { outcome: 'handoff' };
          state = { ...state, step: state.step + 1, linkShared: false };
        }
      }
    }

    state = advanceGoals(goals, state, vars, facts);
    if (state.step >= goals.length || state.turns >= GOAL_MAX_TURNS) {
      return { outcome: 'finished', vars: { ...out, ...goalStateVars({ ...state, step: goals.length }) } };
    }

    const goal = goals[state.step];
    const labels = goal.type === 'capture_lead' ? (await fieldInfo(run.account_id, goal.fields)).labels : {};
    const guidance = goalInstructions(goal, goal.type === 'capture_lead' ? missingLeadFields(goal, vars) : [], labels);
    const intentKey = `flow-ai-goal:${run.id}:${node.node_key}:${messageId ?? `entry:${run.transition_seq ?? 0}`}`;
    const outcome: FlowAiOutcome = await runFlowAiReply({
      accountId: run.account_id,
      userId: run.user_id,
      conversationId: run.conversation_id,
      contactId: run.contact_id,
      config: cfg,
      goalGuidance: guidance,
      intentKey,
      ...(message ? {} : { runId: run.id }),
      allowedUrls: goal.type === 'share_link' ? [goal.url] : [],
    });
    if (outcome.kind === 'handoff') return { outcome: 'handoff' };
    if (outcome.kind === 'unavailable') {
      // The answer may have reached the person: never continue with more bot messages on top of it.
      if (outcome.reason === 'send_uncertain' || outcome.reason === 'turn_uncertain') return { outcome: 'handoff' };
      // A06: nothing written since the tap that started the run: this visit is no turn.
      if (outcome.reason === 'no_message_yet') return { outcome: 'waiting' };
      return { outcome: 'unavailable' };
    }
    state = { ...state, turns: state.turns + 1 };
    if (goal.type === 'share_link' && outcome.text.includes(goal.url)) state = { ...state, linkShared: true };
    const after = advanceGoals(goals, state, vars, facts);
    const finished = after.step >= goals.length;
    const varsOut = { ...out, ...(cfg.var_key ? { [cfg.var_key]: outcome.text.slice(0, 4096) } : {}), ...goalStateVars(after) };
    return finished ? { outcome: 'finished', vars: varsOut } : { outcome: 'continue', vars: varsOut };
  } catch (error) {
    logAiEvent({ feature: 'ai_goals', reason: 'turn_failed', accountId: run.account_id, error });
    return { outcome: 'unavailable' };
  }
}


// ---------------------------------------------------------------------------
// The workspace's Instagram AI auto-reply (ai_workspace_settings.instagram_goals)

export type AutoReplyGoals =
  | { kind: 'none' }
  /** The person declined a capture_lead goal set to hand off. */
  | { kind: 'handoff' }
  | { kind: 'instructions'; instructions: string; allowedUrls: string[] };

/**
 * The goal guidance for one Instagram auto-reply: reads the workspace's goals,
 * captures lead details from the inbound message (same extraction, intent
 * and field-write rules as the flow step, keyed by the conversation), and
 * returns the instructions for the first goal still open. 'none' when there
 * are no goals or on any failure (the auto-reply then answers as before).
 */
export async function instagramAutoReplyGoals(args: { accountId: string; conversationId: string; contactId: string;
  inboundMessageId: string | null; latestText: string }): Promise<AutoReplyGoals> {
  try {
    const goals = await withTenant({ accountId: args.accountId, role: 'owner' }, async (tx) => {
      const [row] = await tx.$queryRaw<{ instagram_goals: unknown }[]>`
        SELECT instagram_goals FROM ai_workspace_settings WHERE account_id=${args.accountId}::uuid`;
      return autoReplyGoalsProblem(row?.instagram_goals) === null ? parseGoals(row?.instagram_goals) : [];
    }, getWorkerPrisma());
    if (!goals.length) return { kind: 'none' };
    const facts = await readFacts(args.accountId, args.conversationId);
    const sharedUrls = await sharedLinks(args.accountId, args.conversationId,
      goals.flatMap((g) => (g.type === 'share_link' ? [g.url] : [])));
    const scope: LeadScope = { accountId: args.accountId, conversationId: args.conversationId, contactId: args.contactId,
      key: `conv:${args.conversationId}` };
    const fields = [...new Set(goals.flatMap((g) => (g.type === 'capture_lead' ? g.fields : [])))];
    const values: Record<string, string | null> = fields.length ? await contactLeadValues(args.accountId, args.contactId, fields) : {};
    const lead = goals.find((g): g is Extract<AiGoal, { type: 'capture_lead' }> => g.type === 'capture_lead');
    const missing = lead ? lead.fields.filter((f) => !values[f]) : [];
    const messageId = args.latestText.trim() ? args.inboundMessageId : null;
    const tags = messageId ? await markedTags(args.accountId, args.contactId) : [];
    if ((missing.length || tags.length) && messageId) {
      const info = await fieldInfo(args.accountId, missing);
      const raw = await extractLead(scope, messageId, args.latestText, missing, info, tags);
      if (raw) await removeTags(scope, raw.removeTags);
      const extracted = raw && { ...raw, values: typedLeadValues(raw.values, info.types) };
      if (extracted) {
        Object.assign(values, extracted.values);
        const written = await writeLead(scope, extracted.values);
        if (Object.keys(extracted.values).length) logAiEvent({ feature: 'ai_goals', reason: 'lead_captured', accountId: args.accountId, flags: written });
        if (extracted.refused && lead?.on_refusal === 'handoff') return { kind: 'handoff' };
        // Declined and set to continue: the goal is given up for this answer.
        if (extracted.refused) for (const f of missing) values[f] ??= 'declined';
      }
    }
    const labels = (await fieldInfo(args.accountId, fields)).labels;
    const next = autoReplyGoalInstructions(goals, facts, values, labels, sharedUrls);
    return next ? { kind: 'instructions', ...next } : { kind: 'none' };
  } catch (error) {
    logAiEvent({ feature: 'ai_goals', reason: 'auto_reply_goals_failed', accountId: args.accountId, error });
    return { kind: 'none' };
  }
}

/** Which of `urls` a bot or agent message of the conversation already carried (its last 200 outgoing messages). */
async function sharedLinks(accountId: string, conversationId: string, urls: readonly string[]): Promise<Set<string>> {
  if (!urls.length) return new Set();
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ url: string }[]>`
    SELECT u.url FROM unnest(${[...urls]}::text[]) AS u(url)
    WHERE EXISTS (SELECT 1 FROM (SELECT m.content_text FROM messages m
        WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type IN ('bot','agent')
        ORDER BY m.created_at DESC LIMIT 200) recent
      WHERE strpos(COALESCE(recent.content_text, ''), u.url) > 0)`, getWorkerPrisma());
  return new Set(rows.map((r) => r.url));
}

/** The contact's current values for lead fields (built-in columns and custom values), read with the worker role. */
async function contactLeadValues(accountId: string, contactId: string, fields: readonly string[]): Promise<Record<string, string | null>> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [contact] = await tx.$queryRaw<{ name: string | null; email: string | null; phone: string | null; company: string | null }[]>`
      SELECT name, email, phone, company FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    const out: Record<string, string | null> = {};
    for (const f of ['name', 'email', 'phone', 'company'] as const) if (fields.includes(f)) out[f] = contact?.[f] ?? null;
    const ids = fields.map(customFieldId).filter((id): id is string => !!id);
    if (ids.length) {
      const rows = await tx.$queryRaw<{ custom_field_id: string; value: string | null }[]>`
        SELECT v.custom_field_id::text AS custom_field_id, v.value FROM contact_custom_values v
        JOIN custom_fields f ON f.id=v.custom_field_id AND f.account_id=${accountId}::uuid
        WHERE v.contact_id=${contactId}::uuid AND v.custom_field_id = ANY(${ids}::uuid[])`;
      for (const r of rows) out[`custom:${r.custom_field_id}`] = r.value;
    }
    return out;
  }, getWorkerPrisma());
}
