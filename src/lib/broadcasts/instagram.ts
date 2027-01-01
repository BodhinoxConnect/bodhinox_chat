// ============================================================
// Instagram broadcasts (Campaigns redesign).
//
// Meta lets a business message an Instagram user only inside the 24-hour
// window that the user's own last message opened. An Instagram broadcast is
// therefore a message to the contacts of an audience whose window is open now.
// It is a free text, or (backlog 69, ./instagram-content-flag) a saved card or
// button message, or the start of a flow. It goes out now or later; whoever's
// window has closed by then is left out with the reason and never sent to.
//
//   createInstagramBroadcast()  - validate, freeze recipients (each with the
//     Instagram conversation it goes through and its first name), insert the
//     campaign and its durable dispatch job in ONE transaction, return the id.
//     What a card campaign sends is frozen too; a flow is started as it is then.
//   deliverInstagramBroadcast() - the worker pass: for every pending
//     recipient, load the conversation's send target, re-check consent and
//     the 24-hour window (closed -> failed, no intent), then send through
//     dispatchOnce under the recipient's broadcast intent key. An ambiguous
//     outcome flags the row uncertain for staff reconciliation; nothing is
//     resent blindly. A flow is started under the same key: one that began is
//     never started a second time for that person, and always counts as sent
//     (with a note when it stopped): a follow-up to "failed" must not reach them.
//
// The message text is never logged.
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { memberAreaRole } from '@/lib/auth/custom-roles';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { requireFeature, requireWithinLimit } from '@/lib/billing/entitlements';
import { instagramCampaignFlows } from '@/lib/flows/member-start';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { requireCampaignSendRoom } from '@/lib/billing/limits';
import {
  checkInstagramButtonTemplate,
  checkInstagramCards,
  checkInstagramText,
  loadInstagramTarget,
  sendInstagramButtonTemplate,
  sendInstagramCards,
  sendInstagramText,
  storeInstagramSentMessage,
  type InstagramSendContext,
} from '@/lib/channels/sender';
import { InstagramError } from '@/lib/instagram/errors';
import { instagramConfig, instagramLimitProtectionEnabled } from '@/lib/instagram/config';
import { heldByLimit, RATE_PAUSE_MS } from '@/lib/instagram/send-limits';
import { STANDARD_WINDOW_MS } from '@/lib/instagram/window';
import { validInstagramText } from '@/lib/instagram/graph';
import { InstagramTemplateError, parseTemplatePayload, readInstagramTemplate, templateMessageRow, type InstagramTemplatePayload } from '@/lib/instagram/message-templates';
import { recheckRefusal, storedRecheck } from '@/lib/broadcasts/send-recheck';
import { DONE_SINCE_SKIP_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { broadcastIntentKey, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/broadcast-core';
import { CAMPAIGN_FLOW_RUN, flowStartKey, IG_FLOW_NOTE } from './instagram-sent';
import { broadcastMessagePayload } from './message-origin';
import { limitedInstagramAccounts } from './number-access';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { audienceSchema, audienceSource, CAMPAIGN_LIMITS, existingCampaign, parseSchedule } from './create-campaign';
import { campaignInstagramContentEnabled, INSTAGRAM_CONTENT_KEY, storedInstagramContent, type StoredInstagramContent } from './instagram-content-flag';

export const INSTAGRAM_TEXT_MAX = 1000;
/** Recipients sent per worker pass; the handler queues the next pass for the rest. */
export const INSTAGRAM_PASS_MAX = 1000;
/** The personalisation token: replaced by each recipient's first name (frozen at creation). */
export const FIRST_NAME_TOKEN = '{first name}';

/** Failure reasons stored on a recipient (shown on the campaign page). */
export const IG_FAILURE = {
  windowClosed: 'Instagram 24-hour window closed before sending',
  noConversation: 'No Instagram conversation for this contact',
  optedOut: 'Contact opted out or is blocked',
  unavailable: 'Instagram account unavailable; reconnect it and use Retry failed',
  rejected: 'Instagram rejected the message',
  flowGone: 'The flow is switched off or deleted, or can no longer be used in a campaign',
  flowBusy: 'Another flow is running in this chat',
  flowHeld: 'The flow does not start again yet for this person (its own limit)',
  flowNotStarted: 'The flow could not start in this chat, for example because its bot is paused',
} as const;

const audience = audienceSchema.superRefine((a, ctx) => {
  if (a.type === 'csv') ctx.addIssue({ code: 'custom', message: 'Instagram campaigns cannot use a CSV audience' });
});
const inputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  text: z.string().max(INSTAGRAM_TEXT_MAX),
  audience,
  /** Backlog 69, only with its switch: a saved card or button message, or a flow to start, instead of the text. */
  content: z.object({ type: z.enum(['template', 'flow']), id: z.string().uuid() }).strict().optional(),
  scheduledAt: z.string().datetime({ offset: true }).optional(),
  /** One id per wizard session: a repeated create with it returns the campaign already created. */
  clientRequestId: z.string().uuid().optional(),
}).strict();
export type InstagramBroadcastInput = z.infer<typeof inputSchema>;

function invalid(message: string): never {
  throw new AuthError(message, 400, 'campaign_input');
}

/** The message a recipient gets: {first name} becomes their first name (or is dropped with its spacing when unknown). */
export function personalizeInstagramText(text: string, firstName: string | null | undefined): string {
  const name = (firstName ?? '').trim();
  if (name) return text.split(FIRST_NAME_TOKEN).join(name);
  return text.replace(/\s*\{first name\}/g, '').replace(/^[\s,]+/, '');
}

/** SQL for "the customer wrote on this Instagram conversation in the last 24 hours". */
const windowOpen = (accountId: string, conversation: Prisma.Sql) => Prisma.sql`EXISTS(SELECT 1 FROM messages m
  WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversation} AND m.sender_type='customer'
    AND m.created_at > now() - interval '24 hours')`; // STANDARD_WINDOW_MS

/** SQL: conversation `cv` is the contact's on Instagram, on one of `accounts` (null: any). */
const onInstagram = (accountId: string, accounts: string[] | null) => Prisma.sql`cv.account_id=${accountId}::uuid AND cv.contact_id=c.id
  AND cv.channel='instagram' AND ${accounts ? Prisma.sql`cv.instagram_account_id = ANY(${accounts}::uuid[])` : Prisma.sql`cv.instagram_account_id IS NOT NULL`}`;

/** The contact's Instagram conversation whose window is open (latest customer message first), or NULL. */
const openConversation = (accountId: string, accounts: string[] | null) => Prisma.sql`(SELECT cv.id FROM conversations cv
  WHERE ${onInstagram(accountId, accounts)}
    AND ${windowOpen(accountId, Prisma.sql`cv.id`)}
  ORDER BY (SELECT max(m.created_at) FROM messages m WHERE m.account_id=cv.account_id AND m.conversation_id=cv.id AND m.sender_type='customer') DESC NULLS LAST, cv.id
  LIMIT 1)`;

function parse(raw: unknown): InstagramBroadcastInput {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) invalid('Invalid Instagram campaign');
  return parsed.data;
}

async function assertMember(tx: TenantTransaction, scope: TenantContext): Promise<void> {
  const role = scope.userId ? await memberAreaRole(tx, scope.accountId, scope.userId, 'campaigns') : null;
  if (!role || !hasMinRole(role, 'agent'))
    throw new ForbiddenError('Campaign creation requires an active agent membership');
}

export interface InstagramAudienceCount {
  /** Contacts of the audience with an Instagram conversation (opted-out and blocked left out). */
  onInstagram: number;
  /** Of those, the ones whose 24-hour window is open now: who would get it. */
  eligible: number;
  /** With a later time: of `eligible`, the ones who are outside by then unless they write again. */
  outByThen?: number;
}

/** How many contacts an Instagram campaign would reach now, in chats of the accounts the member may use. Read-only; CSV audiences are refused. */
export async function countInstagramAudience(scope: TenantContext, raw: unknown): Promise<InstagramAudienceCount> {
  const parsed = audience.safeParse((raw as { audience?: unknown } | null)?.audience);
  if (!parsed.success) invalid('Invalid audience');
  const later = campaignInstagramContentEnabled() ? z.string().datetime({ offset: true }).optional().safeParse((raw as { scheduledAt?: unknown }).scheduledAt) : null;
  if (later && !later.success) invalid('Choose a valid date and time');
  const at = later?.data ? new Date(later.data) : null;
  return withTenant(scope, async (tx) => {
    const { from, where } = await audienceSource(tx, scope, { audience: parsed.data }, 'instagram');
    const accounts = await limitedInstagramAccounts(tx, scope);
    const listed = accounts ? Prisma.sql`AND EXISTS(SELECT 1 FROM conversations cv WHERE ${onInstagram(scope.accountId, accounts)})` : Prisma.empty;
    // The chat with the customer's latest message is the one used (openConversation), so that message decides.
    const outByThen = at ? Prisma.sql`, count(*) FILTER (WHERE (SELECT max(m.created_at) FROM conversations cv JOIN messages m ON m.account_id=cv.account_id
        AND m.conversation_id=cv.id AND m.sender_type='customer' AND m.created_at > now() - interval '24 hours'
        WHERE ${onInstagram(scope.accountId, accounts)}) <= ${at}::timestamptz - interval '24 hours')::int AS out_by_then` : Prisma.empty;
    const [row] = await tx.$queryRaw<{ on_instagram: number; eligible: number; out_by_then?: number }[]>(Prisma.sql`
      SELECT count(*)::int AS on_instagram, count(*) FILTER (WHERE ${openConversation(scope.accountId, accounts)} IS NOT NULL)::int AS eligible ${outByThen}
      FROM (SELECT c.* FROM ${from} WHERE ${where} ${listed} LIMIT ${CAMPAIGN_LIMITS.recipients + 1}) c`);
    return { onInstagram: row?.on_instagram ?? 0, eligible: row?.eligible ?? 0, ...(at ? { outByThen: row?.out_by_then ?? 0 } : {}) };
  }, getWorkerPrisma());
}

/** The saved message or the flow of this workspace that the campaign names, as it is stored on the campaign. */
async function chosenContent(tx: TenantTransaction, accountId: string, { type, id }: NonNullable<InstagramBroadcastInput['content']>): Promise<StoredInstagramContent> {
  if (type === 'flow') {
    const [flow] = await instagramCampaignFlows(tx, accountId, id);
    return flow ? { kind: 'flow', flow_id: flow.id, name: flow.name } : invalid('This flow cannot be used in an Instagram campaign');
  }
  try {
    const { kind, name, payload } = await readInstagramTemplate(tx, accountId, id);
    return { kind, template_id: id, name, payload };
  } catch (error) {
    if (error instanceof InstagramTemplateError) invalid('This saved message is not available');
    throw error;
  }
}

/**
 * Create an Instagram campaign, now or (backlog 69) for later, and queue its first pass. Recipients are the
 * audience's contacts whose Instagram window is open now, on an account the
 * member may use; each is frozen with its conversation and first name.
 * `duplicate`: this request id already made a campaign, which is answered as it is, whatever this request asks for.
 */
export async function createInstagramBroadcast(scope: TenantContext, raw: unknown, now = new Date()): Promise<{ id: string; recipients: number; duplicate?: true }> {
  if (!scope.userId || !scope.role || !hasMinRole(scope.role, 'agent')) throw new ForbiddenError('Campaign creation requires an agent role');
  const input = parse(raw);
  if ((input.content || input.scheduledAt || input.clientRequestId) && !campaignInstagramContentEnabled()) invalid('Instagram campaigns send a text right away');
  const text = input.text.trim();
  if (input.content ? text : !text) invalid(input.content ? 'Send a text, or a saved message or flow, not both' : 'Write the message');
  // The longest a personalised message can get still has to fit Instagram's limit.
  if (text && !validInstagramText(personalizeInstagramText(text, 'x'.repeat(40)))) invalid('The message is too long for Instagram');
  if (!instagramConfig()) throw new InstagramError('instagram_not_enabled');
  return withTenant(scope, async (tx) => {
    await assertMember(tx, scope);
    const again = async () => {
      const existing = await existingCampaign(tx, scope.accountId, input.clientRequestId);
      if (!existing) return null;
      const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT total_recipients::int AS n FROM broadcasts WHERE account_id=${scope.accountId}::uuid AND id=${existing.id}::uuid AND channel='instagram'`;
      return row ? { id: existing.id, recipients: row.n, duplicate: true as const } : invalid('This request id belongs to another campaign');
    };
    const existing = await again();
    if (existing) return existing;
    // After the look-up: a repeated request may come when the chosen time has passed, and the campaign is there already.
    const scheduledAt = parseSchedule(input.scheduledAt, now);
    await requireSendingAllowed(tx, scope.accountId);
    await requireFeature(tx, scope.accountId, 'broadcasts');
    if (scheduledAt) await requireFeature(tx, scope.accountId, 'campaign_scheduling');
    const content = input.content ? await chosenContent(tx, scope.accountId, input.content) : null;
    const { from, where, order, frozen } = await audienceSource(tx, scope, { audience: input.audience }, 'instagram');
    const accounts = await limitedInstagramAccounts(tx, scope);
    const { csvContacts: _csv, ...audienceFilter } = input.audience;
    void _csv;
    const [created] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,
        audience_filter,status,scheduled_at,total_recipients,channel,message_text,template_variables,client_request_id)
      VALUES(${scope.accountId}::uuid,${scope.userId}::uuid,${input.name},'','en_US',${JSON.stringify({ ...audienceFilter, ...frozen })}::jsonb,
        ${scheduledAt ? 'scheduled' : 'sending'},${scheduledAt},0,'instagram',${text || null},${content ? JSON.stringify({ [INSTAGRAM_CONTENT_KEY]: content }) : null}::jsonb,${input.clientRequestId ?? null}::uuid)
      ON CONFLICT (account_id,client_request_id) DO NOTHING RETURNING id::text AS id`;
    // A concurrent create with the same request id waited on the unique index: it returns the winner's campaign.
    if (!created) return (await again()) ?? invalid('Campaign could not be created; try again');
    const id = created.id;
    const total = await tx.$executeRaw(Prisma.sql`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params,conversation_id)
      SELECT ${scope.accountId}::uuid,${id}::uuid,c.id,'pending',jsonb_build_array(left(split_part(btrim(COALESCE(c.name,'')),' ',1),60)),w.conversation_id
      FROM ${from} CROSS JOIN LATERAL (SELECT ${openConversation(scope.accountId, accounts)} AS conversation_id) w
      WHERE ${where} AND w.conversation_id IS NOT NULL
      ORDER BY ${order} LIMIT ${CAMPAIGN_LIMITS.recipients + 1}`);
    if (!total) invalid('Nobody in this audience wrote to you on Instagram in the last 24 hours');
    if (total > CAMPAIGN_LIMITS.recipients) invalid(`Campaigns support at most ${CAMPAIGN_LIMITS.recipients.toLocaleString('en')} recipients`);
    await requireWithinLimit(tx, scope.accountId, 'campaign_recipients', total);
    await requireCampaignSendRoom(tx, scope.accountId, total);
    await tx.$executeRaw`UPDATE broadcasts SET total_recipients=${total} WHERE account_id=${scope.accountId}::uuid AND id=${id}::uuid`;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES('broadcast.dispatch',${scope.accountId}::uuid,${JSON.stringify({ broadcastId: id, scope: 'pending' })}::jsonb,${`broadcast:${id}:initial`},COALESCE(${scheduledAt}::timestamptz, now()))`;
    return { id, recipients: total };
  }, getWorkerPrisma());
}

/** The channel of a campaign. One of a later release is refused: it must never go out as WhatsApp. */
export function knownChannel(channel: string): 'whatsapp' | 'instagram' | 'sms' {
  if (channel === 'whatsapp' || channel === 'instagram' || channel === 'sms') return channel;
  throw new Error('Unknown campaign channel');
}

/** 'instagram', 'sms' or 'whatsapp' (also for an unknown id, so the WhatsApp path keeps its own errors). */
export async function broadcastChannel(accountId: string, broadcastId: string): Promise<'whatsapp' | 'instagram' | 'sms'> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ channel: string }[]>`
    SELECT channel FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`, getWorkerPrisma());
  return rows[0] ? knownChannel(rows[0].channel) : 'whatsapp';
}

interface PendingRow {
  id: string;
  conversation_id: string | null;
  instagram_account_id: string | null;
  template_params: unknown;
  retry_generation: number;
  opted_out: boolean;
  /** How the flow an earlier pass began for this person stands; null when none began. */
  flow_run: string | null;
}

export interface InstagramPassResult {
  sent: number;
  failed: number;
  /** In-scope recipients beyond this pass. */
  remaining: number;
  /** A member paused the campaign mid-pass. */
  stopped: boolean;
  /** Backlog 262: people who wait because Instagram limits their account (rows left as they are, counted in `remaining`). */
  held: string[];
  /** When the first of those accounts goes on. For pending people only when nobody else is left to try now. */
  heldUntil?: Date;
}

const tenant = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Never downgrades a row another pass already marked sent. */
async function markFailed(accountId: string, rowId: string, reason: string, uncertain: boolean, code: number | null = null): Promise<void> {
  await tenant(accountId, (tx) => tx.$executeRaw`UPDATE broadcast_recipients SET status='failed', error_message=${reason}, error_code=${code}::int,
      outcome_uncertain_at=${uncertain ? new Date() : null}
    WHERE account_id=${accountId}::uuid AND id=${rowId}::uuid AND status<>'sent'`);
}

/** The flow did not start for this person; nothing was sent and no run exists. */
class FlowNotStartedError extends NotDispatchedError {
  constructor(readonly reason: string) { super('Campaign flow not started'); }
}

/** SQL: recipient `r` (its contact `c`) is opted out or blocked. */
const OPTED_OUT = Prisma.sql`(c.id IS NULL OR c.opted_out_at IS NOT NULL OR c.instagram_opted_out_at IS NOT NULL OR c.blocked_at IS NOT NULL
  -- The chat may have been linked to another contact since: that contact's STOP counts too.
  OR EXISTS (SELECT 1 FROM conversations v JOIN contacts o ON o.account_id=v.account_id AND o.id=v.contact_id
    WHERE v.account_id=r.account_id AND v.id=r.conversation_id
      AND (o.opted_out_at IS NOT NULL OR o.instagram_opted_out_at IS NOT NULL OR o.blocked_at IS NOT NULL)))`;

/**
 * Starts the campaign's flow for one person, inside their send intent. Whether it began is read from the run itself (its start key is
 * written with it), never from the "started" event, which can get lost. Who has a run already does not come here (`flow_run`).
 */
async function startCampaignFlow(accountId: string, recipientId: string, flow: { id: string; userId: string }, chat: { contactId: string; conversationId: string }): Promise<{ flow: 'started' | 'stopped' }> {
  // Loaded on use: the engine's module graph is large.
  const { startFlowById } = await import('@/lib/flows/engine');
  const startId = flowStartKey(recipientId);
  const began = async () => {
    const [run] = await tenant(accountId, (tx) => tx.$queryRaw<{ status: string }[]>`SELECT status FROM flow_runs
      WHERE account_id=${accountId}::uuid AND contact_id=${chat.contactId}::uuid AND start_key=${startId} LIMIT 1`);
    return run && { flow: run.status === 'failed' ? 'stopped' as const : 'started' as const };
  };
  let outcome;
  try {
    ({ outcome } = await startFlowById({ accountId, userId: flow.userId, ...chat, flowId: flow.id, entryLimit: true, startKey: startId,
      message: { kind: 'text', text: '', meta_message_id: startId } }));
  } catch (error) {
    // An error after the run was made: it began all the same.
    const run = await began();
    if (run) return run;
    throw error;
  }
  if (outcome === 'started') return { flow: 'started' };
  const stopped = await began();
  if (stopped) return stopped;
  throw new FlowNotStartedError(outcome === 'conflict' ? IG_FAILURE.flowBusy : outcome === 'held' ? IG_FAILURE.flowHeld : IG_FAILURE.flowNotStarted);
}

/**
 * One worker pass of an Instagram campaign. `scope` 'pending' sends the rows
 * not yet tried; 'failed' / 'all' also retry failed rows (never the uncertain
 * ones, nor people skipped because they paid). Status counts stay trigger-owned; the caller finalises the status.
 */
export async function deliverInstagramBroadcast(accountId: string, broadcastId: string, scope: 'pending' | 'failed' | 'all', options: {
  assertLease: () => void;
  shouldStop?: () => Promise<boolean>;
  /** Pause between sends (ms); 0 in tests. */
  paceMs?: number;
  /** Epoch ms. Once passed (after at least one row) the pass ends; the untried rows count as remaining. */
  deadline?: number;
  /** The accounts a limited member who asked for this "Retry failed" may use: people in chats of another one are left as they are. */
  allowedAccounts?: readonly string[];
  /** The only people this "Retry failed" wake-up tries (heldRecipientIds). */
  only?: readonly string[];
}): Promise<InstagramPassResult> {
  const statuses = scope === 'pending' ? ['pending'] : scope === 'failed' ? ['failed'] : ['pending', 'failed'];
  const onAllowed = options.allowedAccounts ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM conversations a WHERE a.account_id=r.account_id AND a.id=r.conversation_id
    AND (a.instagram_account_id = ANY(${[...options.allowedAccounts]}::uuid[])) IS NOT TRUE)` : Prisma.empty;
  const listed = options.only ? Prisma.sql`AND r.id = ANY(${[...options.only]}::uuid[])` : Prisma.empty;
  // Backlog 262: until when Instagram limits each account of this pass. Its people wait; those of every other account go on.
  const limited = new Map<string, Date>();
  const { text, content, name, recheck, rows, inScope, waiting } = await tenant(accountId, async (tx) => {
    const [b] = await tx.$queryRaw<{ message_text: string | null; template_variables: unknown; channel: string; name: string | null; audience_filter: unknown }[]>`
      SELECT message_text, template_variables, channel, name, audience_filter FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
    if (!b || b.channel !== 'instagram') return { text: null, content: null, name: null, recheck: null, rows: [] as PendingRow[], inScope: 0, waiting: 0 };
    const people = Prisma.sql`r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status = ANY(${statuses}::text[]) AND r.outcome_uncertain_at IS NULL
        AND COALESCE(r.error_code, 0) <> ALL(${[...DONE_SINCE_SKIP_CODES]}::int[]) ${onAllowed} ${listed}`;
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM broadcast_recipients r WHERE ${people}`;
    const paused = !instagramLimitProtectionEnabled() ? [] : await tx.$queryRaw<{ id: string; until: Date; n: number }[]>`
      SELECT a.id::text AS id, a.sends_paused_until AS until, count(*)::int AS n FROM broadcast_recipients r
      JOIN conversations v ON v.account_id=r.account_id AND v.id=r.conversation_id
      JOIN instagram_accounts a ON a.account_id=v.account_id AND a.id=v.instagram_account_id AND a.sends_paused_until > ${new Date()}::timestamptz
      WHERE ${people} GROUP BY a.id`;
    for (const account of paused) limited.set(account.id, new Date(account.until));
    const rows = await tx.$queryRaw<PendingRow[]>`SELECT r.id::text AS id, r.conversation_id::text AS conversation_id, ch.instagram_account_id::text AS instagram_account_id, r.template_params, r.retry_generation,
        ${OPTED_OUT} AS opted_out,
        ${CAMPAIGN_FLOW_RUN} AS flow_run
      FROM broadcast_recipients r LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
        LEFT JOIN conversations ch ON ch.account_id=r.account_id AND ch.id=r.conversation_id
      WHERE ${people}
      -- People of a limited account come last, or they could fill every pass and keep the others waiting.
      ORDER BY (ch.instagram_account_id = ANY(${[...limited.keys()]}::uuid[])) IS TRUE, r.created_at ASC, r.id ASC LIMIT ${INSTAGRAM_PASS_MAX}`;
    return { text: b.message_text, content: storedInstagramContent(b.template_variables), name: b.name, recheck: storedRecheck(b.audience_filter), rows, inScope: n, waiting: paused.reduce((sum, account) => sum + account.n, 0) };
  });
  const result: InstagramPassResult = { sent: 0, failed: 0, remaining: Math.max(0, inScope - rows.length), stopped: false, held: [] };
  if (!text && !content) return result;
  // Checked against Instagram's limits again: the stored message is not trusted. A flow must still be one a campaign may start.
  let card: InstagramTemplatePayload | null = null, flow: { id: string; userId: string } | null = null;
  if (content?.kind === 'flow') flow = (await tenant(accountId, (tx) => instagramCampaignFlows(tx, accountId, content.flow_id)))[0] ?? null;
  else if (content) try { card = parseTemplatePayload(content.kind, content.payload).payload; } catch (error) { if (!(error instanceof InstagramTemplateError)) throw error; }
  // Whether everybody beyond this pass waits for a limited account too.
  const restWaits = result.remaining <= waiting - rows.filter((row) => row.instagram_account_id && limited.has(row.instagram_account_id)).length;
  const hold = (row: PendingRow) => { result.held.push(row.id); result.remaining++; };
  const pace = options.paceMs ?? 150;

  for (const [index, row] of rows.entries()) {
    // Waits for its account's limit. Still checked first: who opted out or whose window has closed fails now, instead of waiting for nothing.
    const waits = row.instagram_account_id !== null && limited.has(row.instagram_account_id);
    const outOfTime = () => index > 0 && options.deadline !== undefined && Date.now() >= options.deadline;
    // Out of time: who waits anyway is not checked any more in this pass, or a large campaign would keep other work waiting.
    if (waits && outOfTime()) { hold(row); continue; }
    if (pace && !waits) await new Promise((resolve) => setTimeout(resolve, pace));
    // Pause, "Cancel remaining" and the send window are read before every send, after the pacing pause.
    if (options.shouldStop && await options.shouldStop()) {
      result.stopped = true;
      result.remaining += rows.length - index;
      return result;
    }
    // Out of time: the untried rows stay pending; the caller queues the next pass for them.
    if (!waits && outOfTime()) {
      result.remaining += rows.length - index;
      return result;
    }
    // Outside the try: a lost lease aborts the pass and leaves recipients pending, not failed.
    options.assertLease();
    const fail = async (reason: string, uncertain = false, code: number | null = null) => {
      await markFailed(accountId, row.id, reason, uncertain, code);
      result.failed++;
    };
    const sentNow = async (mid: string | null, note: string | null = null) => {
      await tenant(accountId, (tx) => tx.$executeRaw`UPDATE broadcast_recipients SET status='sent', sent_at=COALESCE(sent_at, now()),
          whatsapp_message_id=COALESCE(${mid}, whatsapp_message_id), error_message=${note}, outcome_uncertain_at=NULL
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`);
      result.sent++;
    };
    const intentKey = broadcastIntentKey(broadcastId, row.id, 'ig', row.retry_generation);
    // Their flow began in an earlier pass that could not note it (a stopped worker). Before every refusal below: none of them undoes that.
    if (row.flow_run) {
      // The campaign's own question is answered; a message of the flow that is unclear has its own line in Needs review.
      const open = await tenant(accountId, (tx) => tx.$executeRaw`UPDATE outbound_intents SET status='accepted', result=COALESCE(result, '{}'::jsonb), updated_at=now()
        WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`} AND status IN ('dispatching','unknown')`);
      await sentNow(null, row.flow_run === 'failed' ? IG_FLOW_NOTE.stopped : open && row.flow_run === 'active' ? IG_FLOW_NOTE.interrupted : null);
      continue;
    }
    const firstName = Array.isArray(row.template_params) && typeof row.template_params[0] === 'string' ? row.template_params[0] : null;
    // What the chat shows: the text, or the saved message's row (null for a flow, which stores its own messages).
    const shown = text ? { type: 'text', text: personalizeInstagramText(text, firstName), payload: null }
      : card && content && content.kind !== 'flow' ? { type: 'interactive', ...templateMessageRow({ id: content.template_id, name: content.name, payload: card }) } : null;
    const message = shown?.text ?? '';
    const conversationId = row.conversation_id;
    /** Meta took it: the chat shows the message, then the person counts as sent. */
    const accepted = async (mid: string | null, note: string | null) => {
      if (mid && shown && conversationId) await tenant(accountId, async (tx) => {
        await storeInstagramSentMessage(tx, { accountId, conversationId, senderType: 'bot', senderId: null, contentType: shown.type,
          contentText: message, interactivePayload: { ...shown.payload, ...broadcastMessagePayload(broadcastId, name) }, messageId: mid });
        await tx.$executeRaw`UPDATE conversations SET last_message_text=${message}, last_message_at=now(), updated_at=now()
          WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
      });
      await sentNow(mid, note);
    };
    // The same for a message an earlier pass sent, or may have sent: a closed window or a STOP since then does not make it "not sent".
    const [earlier] = await tenant(accountId, (tx) => tx.$queryRaw<{ status: string; mid: string | null; flow: string | null }[]>`
      SELECT status, result->>'messageId' AS mid, result->>'flow' AS flow FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`} AND status<>'failed'`);
    if (earlier?.status === 'accepted') { await accepted(earlier.mid, earlier.flow === 'stopped' ? IG_FLOW_NOTE.stopped : null); continue; }
    if (earlier) { await fail(UNCERTAIN_SEND_MESSAGE, true); continue; }
    if (row.opted_out) { await fail(IG_FAILURE.optedOut); continue; }
    // Backlogs 347 and 180: made for people who had not paid, or not completed a form, and this one has since. As in deliverBroadcast.
    const refusal = recheck && await tenant(accountId, (tx) => recheckRefusal(tx, accountId, { recipientId: row.id, recheck,
      intentKeys: [intentKey] }));
    if (refusal) {
      await fail(refusal.message, false, refusal.code);
      continue;
    }
    if (!conversationId) { await fail(IG_FAILURE.noConversation); continue; }
    const ctx: InstagramSendContext = { sender: 'automated', now: new Date() };

    // Target, window and content are checked before any intent exists, so a refusal never leaves one behind.
    let target;
    try {
      target = await tenant(accountId, async (tx) => {
        // Again, right before the send: a pass takes a while, and somebody may have sent STOP since it began.
        const [now] = await tx.$queryRaw<{ opted_out: boolean }[]>`SELECT ${OPTED_OUT} AS opted_out FROM broadcast_recipients r
          LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id WHERE r.account_id=${accountId}::uuid AND r.id=${row.id}::uuid`;
        if (now?.opted_out !== false) throw new InstagramError('contact_blocked');
        return loadInstagramTarget(tx, accountId, conversationId);
      });
      // Broadcasts use the standard 24-hour window only (no ad or Human Agent extension).
      const last = target.lastCustomerAt?.getTime() ?? NaN;
      if (!(Number.isFinite(last) && ctx.now.getTime() - last < STANDARD_WINDOW_MS)) throw new InstagramError('instagram_window_closed');
      if (!card && !content) checkInstagramText(target, message, ctx);
      else if (!card) { if (!instagramConfig()) throw new InstagramError('instagram_not_enabled'); }
      else if ('cards' in card) checkInstagramCards(target, card.cards, ctx);
      else checkInstagramButtonTemplate(target, card.text, card.buttons, ctx);
    } catch (error) {
      if (!(error instanceof InstagramError)) throw error;
      await fail(error.code === 'instagram_window_closed' ? IG_FAILURE.windowClosed
        : error.code === 'contact_blocked' ? IG_FAILURE.optedOut
          : error.code === 'not_found' || error.code === 'channel_not_supported' ? IG_FAILURE.noConversation
            : IG_FAILURE.unavailable);
      continue;
    }
    const sendTarget = target;
    if (content && !flow && !card) { await fail(content.kind === 'flow' ? IG_FAILURE.flowGone : IG_FAILURE.rejected); continue; }
    // Limited since the pass began: nobody of this account is tried now.
    if (target.sendsPausedUntil && target.sendsPausedUntil > ctx.now) limited.set(target.instagramAccountId, target.sendsPausedUntil);
    if (limited.has(target.instagramAccountId)) { hold(row); continue; }
    let mid: string | null, note: string | null;
    try {
      const sent = await dispatchOnce<{ messageId?: string; flow?: 'started' | 'stopped' }>(accountId, intentKey,
        () => (flow ? startCampaignFlow(accountId, row.id, flow, { contactId: sendTarget.contactId, conversationId })
          : !card ? sendInstagramText(sendTarget, message, ctx)
            : 'cards' in card ? sendInstagramCards(sendTarget, card.cards, ctx)
              : sendInstagramButtonTemplate(sendTarget, card.text, card.buttons, ctx)), { retryRejected: true });
      // An intent staff reconciled as sent carries no provider result, and a flow's messages have their own.
      mid = sent?.messageId ?? null;
      // A flow that stopped has begun: the person may have got its first messages, so they count as sent, never as failed.
      note = sent?.flow === 'stopped' ? IG_FLOW_NOTE.stopped : null;
    } catch (error) {
      if (error instanceof FlowNotStartedError) { await fail(error.reason); continue; }
      if (error instanceof UncertainDispatchError) { await fail(UNCERTAIN_SEND_MESSAGE, true); continue; }
      // Refused for the limit only: certainly not sent, so this person waits too (the intent is claimed again). The refusal stored the pause.
      if (heldByLimit(error)) {
        const [account] = await tenant(accountId, (tx) => tx.$queryRaw<{ until: Date | null }[]>`SELECT sends_paused_until AS until FROM instagram_accounts
          WHERE account_id=${accountId}::uuid AND id=${sendTarget.instagramAccountId}::uuid AND sends_paused_until > ${new Date()}::timestamptz`);
        limited.set(sendTarget.instagramAccountId, account?.until ? new Date(account.until) : new Date(Date.now() + RATE_PAUSE_MS));
        hold(row);
        continue;
      }
      // Meta refused it (4xx), a local check refused it before Meta, or staging refused an unlisted
      // recipient (APP_ENV=staging only): nothing went out, so fail this row and carry on.
      if (error instanceof MetaApiError || error instanceof InstagramError || (error instanceof Error && (error.name === 'InstagramGraphInputError' || error.name === 'StagingSendRefusedError'))) {
        await fail(IG_FAILURE.rejected);
        continue;
      }
      throw error;
    }
    // After a send, a storage failure throws (the job retries; the accepted intent replays, never resends).
    await accepted(mid, note);
  }
  if (result.held.length && (restWaits || scope !== 'pending')) result.heldUntil = new Date(Math.min(...[...limited.values()].map((until) => until.getTime())));
  return result;
}

/**
 * Backlog 262: a sending campaign whose only work left is wake-ups for a limited account (queueCampaignWakeUp) shows when it goes on.
 * Read from the queued jobs, so a wait that another pass of the campaign left is shown too. 'retry': it could not send and tries again.
 */
export async function showInstagramWait(accountId: string, broadcastId: string): Promise<void> {
  if (!instagramLimitProtectionEnabled()) return;
  await tenant(accountId, (tx) => tx.$executeRaw`UPDATE broadcasts b SET waiting_until=w.at, waiting_reason='retry', updated_at=now()
    FROM (SELECT min(j.run_at) AS at FROM jobs j WHERE j.tenant_id=${accountId}::uuid AND j.type='broadcast.dispatch' AND j.status='pending'
      AND j.payload->>'broadcastId'=${broadcastId} AND starts_with(j.dedupe_key, ${`broadcast:${broadcastId}:guard:`})) w
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.channel='instagram' AND b.status='sending' AND w.at > ${new Date()}::timestamptz`);
}
