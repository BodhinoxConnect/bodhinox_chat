// A05 (140): a member starts one flow, rule or sequence for the customer of a chat, behind INBOX_START_AUTOMATION_ENABLED.
//
// listMemberStarts gives the window its list, with a reason for each one that cannot start now. requestMemberStart checks,
// queues the flow.member_start job and writes the audit row in one transaction; the job's key is the browser's request
// id, so a double click queues once, and the same one pressed again within a minute (by anyone) is refused. The starts of
// one chat run one after the other. handleFlowMemberStart checks everything again, because the chat may have changed.
//
// One start, also when the job runs twice: a flow's run carries the request id (startedRunStatus), a rule runs inside
// dispatchOnce (an unclear result waits in Needs review), and a sequence joined since the request is left alone.
// A flow or rule hands the chat back to the bot as a saved reply button does (withBotHandedBack), and the bot is paused
// again if the start fails, a person wrote or an admin cleared the chat meanwhile. A sequence leaves the pause as it is.
//
// The member's role and chat visibility are checked by the caller's session and in requestMemberStart. Everything else
// is read on the worker connection inside the workspace (the web and the job read the same). Logs and audit: ids and codes only.
import { Prisma } from '@prisma/client';
import { ForbiddenError } from '@/lib/auth/errors';
import { suspensionReason } from '@/lib/billing/suspension';
import { loadInstagramTarget } from '@/lib/channels/sender';
import { scopeIncludes, type Channel } from '@/lib/channels/capabilities';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { pauseActive } from '@/lib/inbox/automation-pause';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { instagramConfig } from '@/lib/instagram/config';
import { InstagramError } from '@/lib/instagram/errors';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { conversationLaneKey } from '@/lib/jobs/lanes';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { startedRunStatus } from '@/lib/api/v1/start-flow';
import { sequenceChatAllowed } from '@/lib/sequences/store';
import { subscribeInTx } from '@/lib/sequences/subscriptions';
import { assertNumberConnected, getNumberConfig, NoNumberError } from '@/lib/whatsapp/numbers';
import { subscribedOn, windowOpenUntil } from './conditions/system';
import { inboxStartAutomationEnabled } from './extra-steps-flag';
import { needsMessagingWindow } from './instagram-validation';
import { startsFromComment, type FlowChannelScope } from './types';
import { outgoingEdges } from './validate';
import type { VersionNode } from './versions';

export const FLOW_MEMBER_START_JOB = 'flow.member_start';

export const MEMBER_START_KINDS = ['flow', 'rule', 'sequence'] as const;
export type MemberStartKind = (typeof MEMBER_START_KINDS)[number];

/** Nothing can start in this chat now. */
export type ChatRefusal = 'channel_not_supported' | 'workspace_suspended' | 'demo_workspace' | 'contact_blocked' | 'contact_opted_out'
  | 'chat_in_spam' | 'not_connected' | 'window_closed';
/** This one is not for this chat, so the list leaves it out. */
type NotOffered = 'not_active' | 'wrong_channel' | 'wrong_number' | 'needs_comment';
/** This one cannot start now; the list shows it with the reason. already_running: also the same one pressed in the last minute (not in the list). */
export type TargetRefusal = 'flow_running' | 'needs_template' | 'already_running';
export type MemberStartRefusal = ChatRefusal | NotOffered | TargetRefusal;

export type MemberStartErrorCode = MemberStartRefusal | 'invalid_request' | 'not_found' | 'target_not_found' | 'request_id_reused';
const STATUS: Partial<Record<MemberStartErrorCode, 400 | 404>> = { invalid_request: 400, not_found: 404, target_not_found: 404 };

export class MemberStartError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(readonly code: MemberStartErrorCode) {
    super(code);
    this.name = 'MemberStartError';
    this.status = STATUS[code] ?? 409;
  }
}

export interface MemberStartItem {
  id: string;
  name: string;
  /** Why it cannot start now, or null. */
  reason: ChatRefusal | TargetRefusal | null;
}
export interface MemberStartList {
  channel: string;
  /** Why nothing can start in this chat, or null. */
  refusal: ChatRefusal | null;
  /** The bot is paused here: starting a flow or rule makes it answer again until a person writes. */
  bot_paused: boolean;
  /** Free messages are allowed (24 hours since the customer's last message). */
  window_open: boolean;
  /** last_started_at: when this contact last entered the flow, test runs left out. */
  flows: (MemberStartItem & { last_started_at: string | null })[];
  rules: MemberStartItem[];
  sequences: MemberStartItem[];
}

export type MemberStartActor = TenantContext & { userId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isKind = (value: unknown): value is MemberStartKind => (MEMBER_START_KINDS as readonly unknown[]).includes(value);

const inWorkspace = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

// ------------------------------------------------------------ is a template the first message?

/**
 * Whether the first message on every path of a published flow is a template: outside the 24-hour window WhatsApp
 * delivers nothing else. A path that goes on in another flow counts as no, because that flow can change on its own.
 */
export function flowOpensWithTemplate(entry: string | null, nodes: readonly VersionNode[]): boolean {
  const byKey = new Map(nodes.map((node) => [node.node_key, node]));
  const seen = new Set<string>();
  const pending = entry ? [entry] : [];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    const node = byKey.get(key);
    if (!node || seen.has(key)) continue;
    seen.add(key);
    if (node.node_type === 'send_template') continue;
    const config = node.config ?? {};
    if (needsMessagingWindow(node.node_type) || node.node_type === 'connect_flow') return false;
    if (Array.isArray(config.actions) && config.actions.some((a: { type?: unknown } | null) => a?.type === 'start_flow')) return false;
    pending.push(...outgoingEdges({ ...node, config }));
  }
  return true;
}

export interface RuleStep { id: string; parent_step_id: string | null; branch: string | null; step_type: string }

/** The same for a rule's steps, given in the order of their position. */
export function ruleOpensWithTemplate(steps: readonly RuleStep[]): boolean {
  type Opens = 'template' | 'free' | 'silent';
  const scope = (parent: string | null, branch: string | null): Opens => {
    for (const step of steps) {
      if (step.parent_step_id !== parent || (parent !== null && step.branch !== branch)) continue;
      if (step.step_type === 'send_template') return 'template';
      if (['send_message', 'send_buttons', 'send_list', 'start_flow'].includes(step.step_type)) return 'free';
      if (step.step_type !== 'condition') continue;
      const paths = [scope(step.id, 'yes'), scope(step.id, 'no')];
      if (paths.includes('free')) return 'free';
      if (paths.every((path) => path === 'template')) return 'template';
      // One path said nothing yet: the steps after the condition decide.
    }
    return 'silent';
  };
  return scope(null, null) !== 'free';
}

// ------------------------------------------------------------ the chat and what could start in it

interface Chat {
  contactId: string; channel: string; whatsappConfigId: string | null;
  botPaused: boolean; flowRunning: boolean; windowOpen: boolean; refusal: ChatRefusal | null;
}

async function connected(tx: TenantTransaction, accountId: string, conversationId: string, channel: string, configId: string | null): Promise<boolean> {
  try {
    if (channel === 'instagram') {
      if (!instagramConfig()) return false;
      await loadInstagramTarget(tx, accountId, conversationId);
    } else assertNumberConnected(await getNumberConfig(tx, accountId, configId));
    return true;
  } catch (error) {
    if (error instanceof NoNumberError || error instanceof InstagramError) return false;
    throw error;
  }
}

/** Null when the chat is not in this workspace. */
async function loadChat(tx: TenantTransaction, accountId: string, conversationId: string): Promise<Chat | null> {
  const [row] = await tx.$queryRaw<{ contact_id: string; channel: string | null; whatsapp_config_id: string | null; bot_paused: boolean;
    bot_paused_until: Date | null; spam: boolean; blocked: boolean; opted_out_at: Date | null; instagram_opted_out_at: Date | null;
    flow_running: boolean; last_customer_at: Date | null; ad_referral_at: Date | null }[]>`
    SELECT v.contact_id::text AS contact_id, v.channel, v.whatsapp_config_id::text AS whatsapp_config_id, v.bot_paused, v.bot_paused_until,
      v.spam_at IS NOT NULL AS spam, c.blocked_at IS NOT NULL AS blocked, c.opted_out_at, c.instagram_opted_out_at,
      EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=v.account_id AND r.contact_id=v.contact_id AND r.conversation_id=v.id
        AND r.status='active' AND r.run_kind<>'event') AS flow_running, m.last_customer_at, m.ad_referral_at
    FROM conversations v JOIN contacts c ON c.account_id=v.account_id AND c.id=v.contact_id
    CROSS JOIN LATERAL (SELECT max(created_at) AS last_customer_at,
        max(created_at) FILTER (WHERE upper(interactive_payload #>> '{ig,referral,source}')='ADS') AS ad_referral_at
      FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=v.id AND sender_type='customer') m
    WHERE v.account_id=${accountId}::uuid AND v.id=${conversationId}::uuid`;
  if (!row) return null;
  const channel = row.channel ?? 'whatsapp';
  const chat: Chat = { contactId: row.contact_id, channel, whatsappConfigId: row.whatsapp_config_id, botPaused: pauseActive(row),
    flowRunning: row.flow_running, windowOpen: false, refusal: null };
  if (channel !== 'whatsapp' && channel !== 'instagram') return { ...chat, refusal: 'channel_not_supported' };
  chat.windowOpen = windowOpenUntil(channel, row.last_customer_at, row.ad_referral_at, new Date()) !== null;
  const suspended = await suspensionReason(tx, accountId);
  if (suspended) chat.refusal = suspended === 'demo' ? 'demo_workspace' : 'workspace_suspended';
  else if (row.blocked) chat.refusal = 'contact_blocked';
  // Any opt-out counts, whatever the workspace's opt-out strength is.
  else if (!subscribedOn(channel, row)) chat.refusal = 'contact_opted_out';
  else if (row.spam && spamProtectionEnabled()) chat.refusal = 'chat_in_spam';
  else if (!(await connected(tx, accountId, conversationId, channel, chat.whatsappConfigId))) chat.refusal = 'not_connected';
  // On WhatsApp a template may still go out, so each one is judged by its own first message.
  else if (!chat.windowOpen && channel === 'instagram') chat.refusal = 'window_closed';
  return chat;
}

interface Target { id: string; name: string; userId: string | null; reason: NotOffered | TargetRefusal | null }

/** The active ones of a kind, or exactly `id` whatever its state (none: not in this workspace). By name. */
async function loadTargets(tx: TenantTransaction, accountId: string, chat: Chat, kind: MemberStartKind, id: string | null): Promise<Target[]> {
  const channel = chat.channel as Channel;
  const templateOnly = channel === 'whatsapp' && !chat.windowOpen;
  if (kind === 'flow') {
    const rows = await tx.$queryRaw<{ id: string; name: string; user_id: string; active: boolean; whatsapp_config_id: string | null;
      channel_scope: FlowChannelScope; triggers: string[]; entry_node_id: string | null; nodes: VersionNode[] }[]>`
      SELECT f.id::text AS id, f.name, f.user_id::text AS user_id, (f.status='active' AND v.id IS NOT NULL) AS active,
        f.whatsapp_config_id::text AS whatsapp_config_id, v.channel_scope, v.entry_node_id, COALESCE(v.nodes,'[]'::jsonb) AS nodes,
        jsonb_path_query_array(COALESCE(v.extra_triggers,'[]'::jsonb), '$[*].trigger_type') || to_jsonb(COALESCE(v.trigger_type,'')) AS triggers
      FROM flows f LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
      WHERE f.account_id=${accountId}::uuid AND (f.id=${id}::uuid OR (${id}::uuid IS NULL AND f.status='active'))
      ORDER BY lower(f.name), f.id`;
    return rows.map((row) => ({ id: row.id, name: row.name, userId: row.user_id,
      reason: !row.active ? 'not_active'
        : !scopeIncludes(row.channel_scope, channel) ? 'wrong_channel'
        : channel === 'whatsapp' && row.whatsapp_config_id && row.whatsapp_config_id !== chat.whatsappConfigId ? 'wrong_number'
        // There is no comment to answer: such a flow begins with a reply to one.
        : row.triggers.some(startsFromComment) || row.nodes.some((n) => n.node_type === 'ig_comment_reply' || n.node_type === 'ig_private_reply') ? 'needs_comment'
        : chat.flowRunning ? 'flow_running'
        : templateOnly && !flowOpensWithTemplate(row.entry_node_id, row.nodes) ? 'needs_template' : null }));
  }
  if (kind === 'rule') {
    const rows = await tx.$queryRaw<{ id: string; name: string; user_id: string; active: boolean; channel: string; steps: RuleStep[] }[]>`
      SELECT a.id::text AS id, a.name, a.user_id::text AS user_id, (a.is_active AND a.archived_at IS NULL) AS active, a.channel,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'parent_step_id',s.parent_step_id,'branch',s.branch,'step_type',s.step_type)
          ORDER BY s.position),'[]'::jsonb) FROM automation_steps s WHERE s.account_id=a.account_id AND s.automation_id=a.id) AS steps
      FROM automations a
      WHERE a.account_id=${accountId}::uuid AND (a.id=${id}::uuid OR (${id}::uuid IS NULL AND a.is_active AND a.archived_at IS NULL))
      ORDER BY lower(a.name), a.id`;
    return rows.map((row) => ({ id: row.id, name: row.name, userId: row.user_id,
      reason: !row.active ? 'not_active' : row.channel !== channel ? 'wrong_channel'
        : templateOnly && !ruleOpensWithTemplate(row.steps) ? 'needs_template' : null }));
  }
  const rows = await tx.$queryRaw<{ id: string; name: string; active: boolean; channel: string; running: boolean }[]>`
    SELECT q.id::text AS id, q.name, q.status='active' AS active, q.channel,
      EXISTS(SELECT 1 FROM sequence_subscriptions s WHERE s.account_id=q.account_id AND s.sequence_id=q.id
        AND s.contact_id=${chat.contactId}::uuid AND s.status IN ('active','sending')) AS running
    FROM sequences q
    WHERE q.account_id=${accountId}::uuid AND (q.id=${id}::uuid OR (${id}::uuid IS NULL AND q.status='active'))
    ORDER BY lower(q.name), q.id`;
  // Outside the window a sequence sends its own templates (sequences/whatsapp.ts).
  return rows.map((row) => ({ id: row.id, name: row.name, userId: null,
    reason: !row.active ? 'not_active' : row.channel !== channel ? 'wrong_channel' : row.running ? 'already_running' : null }));
}

/**
 * Backlog 69: the flows an Instagram campaign can start, by the same rules as a member in an Instagram chat with open hours and no other
 * flow running: live, on Instagram, and not one that answers a comment. `id`: only that one (none: it cannot be used, or is not here).
 */
export async function instagramCampaignFlows(tx: TenantTransaction, accountId: string, id: string | null): Promise<{ id: string; name: string; userId: string }[]> {
  const chat: Chat = { contactId: '', channel: 'instagram', whatsappConfigId: null, botPaused: false, flowRunning: false, windowOpen: true, refusal: null };
  return (await loadTargets(tx, accountId, chat, 'flow', id)).flatMap(({ id: flowId, name, userId, reason }) => (reason === null && userId ? [{ id: flowId, name, userId }] : []));
}

const NOT_OFFERED: readonly (string | null)[] = ['not_active', 'wrong_channel', 'wrong_number', 'needs_comment'] satisfies NotOffered[];

/** 'not_found' for another workspace's chat and one hidden from this member. */
async function assertVisible(actor: MemberStartActor, conversationId: string): Promise<void> {
  const seen = isUuid(conversationId) ? await withTenant(actor, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT conversations.id::text AS id
    FROM conversations WHERE conversations.account_id=${actor.accountId}::uuid AND conversations.id=${conversationId}::uuid
      AND ${conversationVisible('conversations')}`) : [];
  if (!seen.length) throw new MemberStartError('not_found');
}

/** A sequence writes in the customer's newest chat on its channel, which can be another one than this. */
const sequencesAllowed = (actor: MemberStartActor, chat: Pick<Chat, 'channel' | 'contactId'>): Promise<boolean> =>
  withTenant(actor, (tx) => sequenceChatAllowed(tx, actor, chat.channel, chat.contactId));

/** What the member could start in this chat. */
export async function listMemberStarts(actor: MemberStartActor, conversationId: string): Promise<MemberStartList> {
  await assertVisible(actor, conversationId);
  const { accountId } = actor;
  const list = await inWorkspace(accountId, async (tx) => {
    const chat = await loadChat(tx, accountId, conversationId);
    if (!chat) throw new MemberStartError('not_found');
    const { refusal } = chat;
    const offered = async (kind: MemberStartKind): Promise<MemberStartItem[]> => refusal === 'channel_not_supported' ? []
      : (await loadTargets(tx, accountId, chat, kind, null)).filter((t) => !NOT_OFFERED.includes(t.reason))
        .map(({ id, name, reason }) => ({ id, name, reason: refusal ?? (reason as TargetRefusal | null) }));
    const flows = await offered('flow');
    // Runs of this contact only; fast once flow_runs_contact_idx (pull request 300) is live.
    const last = new Map(flows.length ? (await tx.$queryRaw<{ flow_id: string; at: Date }[]>`
      SELECT flow_id::text AS flow_id, max(started_at) AS at FROM flow_runs
      WHERE account_id=${accountId}::uuid AND contact_id=${chat.contactId}::uuid AND flow_version_id IS NOT NULL
      GROUP BY flow_id`).map((row) => [row.flow_id, row.at.toISOString()]) : []);
    return { contactId: chat.contactId, channel: chat.channel, refusal, bot_paused: chat.botPaused, window_open: chat.windowOpen,
      flows: flows.map((flow) => ({ ...flow, last_started_at: last.get(flow.id) ?? null })),
      rules: await offered('rule'), sequences: await offered('sequence') };
  });
  const { contactId, ...starts } = list;
  return starts.sequences.length && !(await sequencesAllowed(actor, { channel: list.channel, contactId })) ? { ...starts, sequences: [] } : starts;
}

// ------------------------------------------------------------ the request

interface StartRequest { conversationId: string; kind: MemberStartKind; targetId: string; requestId: string; userId: string }
/**
 * requestedAt: the database's time when the start was stored, to compare with what was written since.
 * contactId and botPaused: the chat's contact and pause at that time (a merge or the hand-back may change them).
 */
type QueuedStart = StartRequest & { requestedAt: string; contactId?: string; botPaused?: boolean };
/** The same start in the same chat is taken for a second press of it, whoever pressed. */
const REPEAT_SECONDS = 60;

export interface MemberStartInput { kind: MemberStartKind; id: string; requestId: string }

/** The body { kind, id, request_id }: nothing else is accepted. */
export function parseMemberStart(body: unknown): MemberStartInput {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const { kind, id, request_id: requestId, ...rest } = input;
  if (!isKind(kind) || !isUuid(id) || !isUuid(requestId) || Object.keys(rest).length) throw new MemberStartError('invalid_request');
  return { kind, id: id.toLowerCase(), requestId: requestId.toLowerCase() };
}

/** Whether this request is queued already (a double click); the same id for another start is refused. */
async function alreadyQueued(accountId: string, dedupeKey: string, wanted: StartRequest): Promise<boolean> {
  const [job] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ payload: Partial<StartRequest> }[]>`SELECT payload FROM jobs
    WHERE dedupe_key=${dedupeKey} AND type=${FLOW_MEMBER_START_JOB} AND tenant_id=${accountId}::uuid`);
  if (!job) return false;
  for (const key of ['conversationId', 'kind', 'targetId', 'userId'] as const)
    if (job.payload[key] !== wanted[key]) throw new MemberStartError('request_id_reused');
  return true;
}

/** An admin asked to clear or delete the chat after `since`: requestChatDelete writes this audit row with its job. */
const clearedSince = (accountId: string, conversationId: string, since: Prisma.Sql) => Prisma.sql`EXISTS(SELECT 1 FROM audit_logs c
  WHERE c.account_id=${accountId}::uuid AND c.created_at > ${since} AND c.resource_id=${conversationId}
    AND c.action IN ('inbox.chat_clear_requested','inbox.chat_delete_requested'))`;

/** Checks and queues one start. Returns once the job and its audit row are stored; throws MemberStartError otherwise. */
export async function requestMemberStart(actor: MemberStartActor, conversationId: string, { kind, id, requestId }: MemberStartInput): Promise<void> {
  assertLiveEffects('job');
  await assertVisible(actor, conversationId);
  const { accountId, userId } = actor;
  const start: StartRequest = { conversationId: conversationId.toLowerCase(), kind, targetId: id, requestId, userId };
  const dedupeKey = `member-start:${accountId}:${requestId}`;
  // First, so that a second click is answered like the first one and not with "a flow is already running".
  if (await alreadyQueued(accountId, dedupeKey, start)) return;
  const { refusal, inChat } = await inWorkspace(accountId, async (tx): Promise<{ refusal: MemberStartErrorCode | null; inChat?: Chat }> => {
    const chat = await loadChat(tx, accountId, conversationId);
    if (!chat) return { refusal: 'not_found' };
    if (chat.refusal === 'channel_not_supported') return { refusal: chat.refusal };
    const [target] = await loadTargets(tx, accountId, chat, kind, id);
    return { refusal: target ? chat.refusal ?? target.reason : 'target_not_found', inChat: chat };
  });
  if (refusal) throw new MemberStartError(refusal);
  if (kind === 'sequence' && inChat && !(await sequencesAllowed(actor, inChat))) throw new ForbiddenError('No access to this channel');
  // On the worker connection: an agent's own transaction reads nothing from the audit log.
  const queued = await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    // The first lock, as for an incoming message (conversation, then jobs): two presses in one chat go one after the other.
    const [chat] = await tx.$queryRaw<{ contact_id: string; bot_paused: boolean; bot_paused_until: Date | null }[]>`SELECT contact_id::text AS contact_id,
      bot_paused, bot_paused_until FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
    if (!chat) throw new MemberStartError('not_found');
    const payload = JSON.stringify({ ...start, contactId: chat.contact_id, botPaused: pauseActive(chat) });
    const inserted = await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,lane_key)
      VALUES(${FLOW_MEMBER_START_JOB},${accountId}::uuid,${payload}::jsonb || jsonb_build_object('requestedAt',now()),${dedupeKey},5,
        ${conversationLaneKey(start.conversationId)}) ON CONFLICT(dedupe_key) DO NOTHING`;
    if (!inserted) return false;
    // A clear of the chat ended the earlier one, so a press after it counts as new.
    const repeated = await tx.$queryRaw<unknown[]>`SELECT 1 FROM audit_logs s WHERE s.account_id=${accountId}::uuid
      AND s.created_at > now() - make_interval(secs => ${REPEAT_SECONDS}::int) AND s.action='conversation.automation_started' AND s.resource_id=${id}
      AND s.metadata->>'conversation_id'=${start.conversationId} AND s.metadata->>'kind'=${kind}
      AND NOT ${clearedSince(accountId, start.conversationId, Prisma.sql`s.created_at`)} LIMIT 1`;
    // Takes the job back too.
    if (repeated.length) throw new MemberStartError('already_running');
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,'conversation.automation_started',${id},
        ${JSON.stringify({ conversation_id: start.conversationId, kind, request_id: requestId })}::jsonb)`;
    return true;
  }, getWorkerPrisma());
  // Two clicks at the same moment: the other one queued it.
  if (!queued && !(await alreadyQueued(accountId, dedupeKey, start))) throw new Error('Job dedupe identity mismatch');
}

// ------------------------------------------------------------ the job

function parseJob(payload: Record<string, unknown>): QueuedStart {
  const { conversationId, kind, targetId, requestId, userId, requestedAt, contactId, botPaused } = payload;
  if (!isUuid(conversationId) || !isKind(kind) || !isUuid(targetId) || !isUuid(requestId) || !isUuid(userId)
    || typeof requestedAt !== 'string' || !Number.isFinite(Date.parse(requestedAt))) throw new Error('Invalid flow.member_start contract');
  return { conversationId, kind, targetId, requestId, userId, requestedAt, contactId: isUuid(contactId) ? contactId : undefined, botPaused: botPaused === true };
}

/**
 * What ends a start since it was asked for: a person of the team (also from the phone app) wrote, so the chat is theirs
 * again, or an admin asked to clear or delete the chat.
 */
async function endedSince(tx: TenantTransaction, accountId: string, start: QueuedStart): Promise<'person_wrote' | 'chat_cleared' | null> {
  const [since] = await tx.$queryRaw<{ wrote: boolean; cleared: boolean }[]>`SELECT
    EXISTS(SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${start.conversationId}::uuid
      AND sender_type='agent' AND created_at > ${start.requestedAt}::timestamptz) AS wrote,
    ${clearedSince(accountId, start.conversationId, Prisma.sql`${start.requestedAt}::timestamptz`)} AS cleared`;
  return since.cleared ? 'chat_cleared' : since.wrote ? 'person_wrote' : null;
}

type Checked = { refusal: string } | { refusal: null; contactId: string; target: Target };

async function checkAgain(tx: TenantTransaction, accountId: string, start: QueuedStart): Promise<Checked> {
  const chat = await loadChat(tx, accountId, start.conversationId);
  if (!chat) return { refusal: 'chat_gone' };
  if (chat.refusal) return { refusal: chat.refusal };
  const [target] = await loadTargets(tx, accountId, chat, start.kind, start.targetId);
  if (!target) return { refusal: 'target_gone' };
  if (target.reason) return { refusal: target.reason };
  const ended = await endedSince(tx, accountId, start);
  if (ended) return { refusal: ended };
  return { refusal: null, contactId: chat.contactId, target };
}

async function startSequence(accountId: string, start: QueuedStart): Promise<string> {
  return inWorkspace(accountId, async (tx) => {
    // A repeated job whose first try did subscribe: also when the customer has left the sequence since.
    const joined = await tx.$queryRaw<unknown[]>`SELECT 1 FROM sequence_subscriptions s
      JOIN conversations v ON v.account_id=s.account_id AND v.contact_id=s.contact_id AND v.id=${start.conversationId}::uuid
      WHERE s.account_id=${accountId}::uuid AND s.sequence_id=${start.targetId}::uuid AND s.subscribed_at >= ${start.requestedAt}::timestamptz`;
    if (joined.length) return 'already_started';
    const checked = await checkAgain(tx, accountId, start);
    return checked.refusal ?? subscribeInTx(tx, accountId, checked.contactId, start.targetId);
  });
}

/** A flow or rule: the bot answers again, then it starts, or the bot is paused again. */
async function startHandedBack(accountId: string, start: QueuedStart, startId: string): Promise<string> {
  // Nothing was sent or changed yet, so a failed read is safe to try again (a rule: dispatchOnce releases the intent).
  const read = <T>(work: (tx: TenantTransaction) => Promise<T>) => inWorkspace(accountId, work)
    .catch(() => { throw new NotDispatchedError('Member start lookup failed'); });
  const checked = await read((tx) => checkAgain(tx, accountId, start));
  if (checked.refusal !== null) return checked.refusal;
  const { contactId, target } = checked;
  const { conversationId } = start;
  // Loaded on use: the engines' module graph is large, and the web only lists and queues.
  const [{ withBotHandedBack }, { databaseAdmin }, { runAutomationById }, { startFlowById }] = await Promise.all([
    import('@/lib/whatsapp/quick-reply-actions'), import('./admin-client'), import('@/lib/automations/engine'), import('./engine')]);
  const result = await withBotHandedBack<{ outcome: string }>(databaseAdmin(), { accountId, conversationId, contactId }, async () => {
    // Once more, now that the pause is lifted: whoever writes from here on pauses the bot, and the engines ask that before each send.
    const ended = await read((tx) => endedSince(tx, accountId, start));
    if (ended) return { outcome: ended };
    return start.kind === 'rule'
      ? runAutomationById({ accountId, automationId: target.id, contactId, context: { conversation_id: conversationId, message_text: '' } })
      // A clear choice by a member, so the flow's entry limit does not hold. startId is what startedRunStatus looks for.
      : startFlowById({ accountId, userId: target.userId!, contactId, conversationId, flowId: target.id, entryLimit: false,
        message: { kind: 'text', text: '', meta_message_id: startId } });
  });
  // The chat changed at this very moment (a new message, a merge): nothing was started, so the job tries again.
  if ('notHandedBack' in result) throw new NotDispatchedError('Member start: the chat changed');
  return result.outcome;
}

/** For a chat that a stopped worker may have left with the bot on: it waits for a person again. */
const pauseAgain = (accountId: string, conversationId: string) => inWorkspace(accountId, (tx) => tx.$executeRaw`UPDATE conversations
  SET bot_paused=true WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND NOT bot_paused`);
/** The bot belongs on after these: this start ran, or another flow has the chat. */
const BOT_STAYS_ON = ['started', 'already_started', 'flow_running', 'conflict'];

/**
 * The `flow.member_start` job. A start that is no longer possible ends quietly; its code is in the log.
 * repeated: an earlier try of this job did not finish, perhaps after the hand-back.
 */
export async function handleFlowMemberStart(accountId: string, payload: Record<string, unknown>, repeated = false): Promise<void> {
  const start = parseJob(payload);
  const { kind, targetId, conversationId, requestId } = start;
  const startId = `member-start:${requestId}`;
  let outcome: string;
  if (!inboxStartAutomationEnabled()) outcome = 'switched_off';
  else if (kind === 'sequence') outcome = await startSequence(accountId, start);
  else {
    const [chat] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ contact_id: string }[]>`SELECT contact_id::text AS contact_id
      FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`);
    if (!chat) outcome = 'chat_gone';
    else if (kind === 'flow')
      outcome = await startedRunStatus(accountId, chat.contact_id, targetId, startId) ? 'already_started' : await startHandedBack(accountId, start, startId);
    // The key has the form of a contact-event rule's, so Needs review shows the customer. The contact of the request, so
    // that a merge before a repeat does not make a new key; the rule itself runs for the chat's contact of now.
    else outcome = (await dispatchOnce(accountId, `contact-event:${targetId}:${start.contactId ?? chat.contact_id}:${requestId}`,
      async () => ({ outcome: await startHandedBack(accountId, start, startId) }), { retryRejected: true })
      .catch(async (error: unknown) => {
        // Nobody knows what was sent.
        if (error instanceof UncertainDispatchError && start.botPaused) await pauseAgain(accountId, conversationId);
        throw error;
      })).outcome;
  }
  if (repeated && kind !== 'sequence' && start.botPaused && !BOT_STAYS_ON.includes(outcome)) await pauseAgain(accountId, conversationId);
  console.info('[member start] done', { kind, conversationId, targetId, outcome });
}
