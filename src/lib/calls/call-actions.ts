/**
 * Answering WhatsApp calls in the inbox (v2.0-b): claim, release, answer, decline, hang up and the live-call list.
 * Server only. Callers (the /api/calls routes) have already checked the session, role, CSRF, calls.use and the
 * rate limit; every function here checks again that the member may take calls on the call's number
 * (member_channel_allows) and answers not_found otherwise, also for another workspace's call id.
 *
 * whatsapp_calls is written only by the worker role and its SDP columns are readable only by it, so reads and
 * writes run in a worker-role tenant transaction with account_id pinned in every statement.
 *
 * Outbound intents (no blind re-sends): the answer is recorded (sdp_answer set while ringing) and committed
 * before Meta is asked to accept; Meta is called at most once per request. A refused accept clears the intent so
 * the call rings for others again; an unclear one is left in place and settled by the terminate webhook or the
 * sweep, never re-sent. A decline is recorded before Meta is asked, so a later terminate webhook changes nothing.
 * Logs carry the call id and an outcome enum only: never SDP, a phone number, a name or Meta's message text.
 */
import { Prisma } from '@prisma/client';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { isOpen } from '@/lib/inbox/hours';
import { agentStatusV2Enabled } from '@/lib/presence-away';
import { isDryRun } from '@/lib/runtime/dry-run-guard';
import { TRANSIENT_REFUSAL_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { applyCallPatch } from '@/lib/whatsapp/calling/call-webhook';
import { callAction, metaOutcome } from '@/lib/whatsapp/calling/meta-calls';
import { CALL_STATUS_RANK, nextCallState, RING_TIMEOUT_SECONDS, type CallStatus } from '@/lib/whatsapp/calling/state';
import { callBridgeEnabled } from './bridge-flag';
import { listBridgeState, type BridgeInfo, type BridgeInvite } from './bridge-list';
import { CallError } from './errors';
import { ACCEPT_SETTLE_SECONDS, CLAIM_TTL_SECONDS, RING_ACK_TOUCH_SECONDS } from './limits';
import { assigneeReadySql, redirectReadySql, ringsFor } from './ring-targets';

export interface Member {
  accountId: string;
  userId: string;
  role: AccountRole;
}

export interface CallMetaClient {
  callAction: typeof callAction;
}
const defaultClient: CallMetaClient = { callAction };

export interface CallRow {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatus;
  whatsapp_config_id: string;
  meta_call_id: string;
  answered_by: string | null;
  accepted_at: Date | null;
  started_at: Date;
  last_event_at: Date;
  accept_dispatched: boolean;
}

export const asWorker = <T>(member: Member, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId: member.accountId, role: 'owner' }, fn, getWorkerPrisma());

const terminal = (status: CallStatus) => CALL_STATUS_RANK[status] >= 2;

/** SQL boolean: the member's role may take calls (calls.use for agent and up, unless restricted for the role). */
export function mayCallSql(member: Member): Prisma.Sql {
  return Prisma.sql`(${member.role} IN ('owner', 'admin', 'agent') AND (${member.role} = 'owner'
    OR NOT EXISTS (SELECT 1 FROM role_permission_restrictions r
      WHERE r.account_id = ${member.accountId}::uuid AND r.role = ${member.role} AND r.permission = 'calls.use')))`;
}

/** The inbound call ('any': also one we placed, v2.0-c), when the member may take calls on its number; otherwise not_found. */
export async function loadCall(
  tx: TenantTransaction, member: Member, callId: string, lock = false, direction: 'inbound' | 'any' = 'inbound',
): Promise<CallRow> {
  const rows = await tx.$queryRaw<(CallRow & { allowed: boolean })[]>(Prisma.sql`
    SELECT c.id::text AS id, c.direction, c.status, c.whatsapp_config_id::text AS whatsapp_config_id, c.meta_call_id,
      c.answered_by::text AS answered_by, c.accepted_at, c.started_at, c.last_event_at,
      (c.sdp_answer IS NOT NULL) AS accept_dispatched,
      (${mayCallSql(member)}
        AND member_channel_allows(c.account_id, ${member.userId}::uuid, ${member.role}, 'whatsapp', c.whatsapp_config_id, NULL)) AS allowed
    FROM whatsapp_calls c
    WHERE c.account_id = ${member.accountId}::uuid AND c.id = ${callId}::uuid
      ${direction === 'inbound' ? Prisma.sql`AND c.direction = 'inbound'` : Prisma.empty}
    ${lock ? Prisma.sql`FOR UPDATE OF c` : Prisma.empty}`);
  const row = rows[0];
  if (!row || !row.allowed) throw new CallError('not_found', 404);
  return row;
}

/** Why a guarded update matched nothing: the call ended, or someone else holds it. */
export async function refusal(member: Member, callId: string): Promise<CallError> {
  const row = await asWorker(member, (tx) => loadCall(tx, member, callId));
  return terminal(row.status) ? new CallError('ended', 409) : new CallError('claimed', 409);
}

/** The number's Graph id and token (app role, the member's own context); disconnected = 409. */
export async function numberToken(member: Member, configId: string): Promise<{ phoneNumberId: string; accessToken: string }> {
  const row = await withTenant({ accountId: member.accountId, userId: member.userId, role: member.role }, async (tx) => {
    try {
      return await getNumberConfig(tx, member.accountId, configId);
    } catch (error) {
      if (error instanceof NoNumberError) throw new CallError('not_found', 404);
      throw error;
    }
  });
  if (isNumberDisconnected(row)) throw new CallError('disconnected', 409);
  return { phoneNumberId: row.phone_number_id, accessToken: decrypt(row.access_token) };
}

function metaCode(error: unknown): number | undefined {
  return error instanceof MetaApiError && error.code !== null ? error.code : undefined;
}

function log(event: string, callId: string, outcome: string): void {
  console.warn(`[calls] ${event}`, { call: callId, outcome });
}

/** Rule 1: one winner. Only this response ever carries the SDP offer. */
export async function claimCall(member: Member, callId: string): Promise<{ sdpOffer: string }> {
  const offer = await asWorker(member, async (tx) => {
    await loadCall(tx, member, callId);
    const rows = await tx.$queryRaw<{ sdp_offer: string }[]>`
      UPDATE whatsapp_calls SET answered_by = ${member.userId}::uuid, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing'
        AND sdp_offer IS NOT NULL AND sdp_answer IS NULL
        AND (answered_by IS NULL OR answered_by = ${member.userId}::uuid
          OR updated_at < now() - make_interval(secs => ${CLAIM_TTL_SECONDS}::int))
      RETURNING sdp_offer`;
    return rows[0]?.sdp_offer ?? null;
  });
  if (offer === null) {
    const error = await refusal(member, callId);
    log('claim', callId, error.code);
    throw error;
  }
  return { sdpOffer: offer };
}

/** Rule 2: give a claim back before anything was sent to Meta. */
export async function releaseClaim(member: Member, callId: string): Promise<{ released: boolean }> {
  return asWorker(member, async (tx) => {
    await loadCall(tx, member, callId);
    const count = await tx.$executeRaw`
      UPDATE whatsapp_calls SET answered_by = NULL, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND status = 'ringing'
        AND answered_by = ${member.userId}::uuid AND sdp_answer IS NULL`;
    return { released: count === 1 };
  });
}

export type AnswerResult = { status: 'accepted'; acceptedAt: Date } | { status: 'ended' } | { status: 'uncertain' };

/** Rule 3: record the answer (the intent), then ask Meta to accept once. */
export async function answerCall(member: Member, callId: string, sdp: string, client: CallMetaClient = defaultClient): Promise<AnswerResult> {
  const before = await asWorker(member, (tx) => loadCall(tx, member, callId));
  if (before.answered_by === member.userId && (before.accept_dispatched || before.status === 'accepted')) {
    throw new CallError('already_answering', 409);
  }
  if (terminal(before.status)) throw new CallError('ended', 409);
  if (before.status !== 'ringing' || before.answered_by !== member.userId) throw new CallError('not_claimed', 409);

  const number = await numberToken(member, before.whatsapp_config_id);

  const metaCallId = await asWorker(member, async (tx) => {
    const rows = await tx.$queryRaw<{ meta_call_id: string }[]>`
      UPDATE whatsapp_calls SET sdp_answer = ${sdp}, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND status = 'ringing'
        AND answered_by = ${member.userId}::uuid AND sdp_answer IS NULL
      RETURNING meta_call_id`;
    return rows[0]?.meta_call_id ?? null;
  });
  if (metaCallId === null) {
    const now = await asWorker(member, (tx) => loadCall(tx, member, callId));
    if (now.answered_by === member.userId && now.accept_dispatched) throw new CallError('already_answering', 409);
    if (terminal(now.status)) throw new CallError('ended', 409);
    throw new CallError('not_claimed', 409);
  }

  // Committed: the accept is on record before Meta is asked, and is never sent twice.
  try {
    await client.callAction({ ...number, callId: metaCallId, action: 'accept', sdpAnswer: sdp });
  } catch (error) {
    const outcome = metaOutcome(error);
    log('answer', callId, outcome);
    if (outcome === 'refused') {
      await asWorker(member, (tx) => tx.$executeRaw`
        UPDATE whatsapp_calls SET sdp_answer = NULL, answered_by = NULL, updated_at = now()
        WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND status = 'ringing'
          AND answered_by = ${member.userId}::uuid`);
      throw new CallError('refused', 409, metaCode(error));
    }
    return { status: 'uncertain' };
  }

  const result = await asWorker(member, async (tx): Promise<AnswerResult> => {
    const row = await loadCall(tx, member, callId, true);
    if (terminal(row.status)) return { status: 'ended' };
    const at = new Date();
    const transition = nextCallState(row, { type: 'accepted', at });
    const patch = transition?.patch ?? { status: row.status, last_event_at: row.last_event_at };
    await applyCallPatch(tx, row.id, { ...patch, sdp_offer: null, sdp_answer: null });
    return { status: 'accepted', acceptedAt: transition?.patch.accepted_at ?? row.accepted_at ?? at };
  });
  log('answer', callId, result.status);
  return result;
}

export type MetaResult = 'ok' | 'refused' | 'uncertain' | 'skipped';

/** Rule 4: decline. The row is rejected (and audited) first, then Meta is asked once. */
export async function rejectCall(member: Member, callId: string, client: CallMetaClient = defaultClient): Promise<{ status: 'rejected'; meta: MetaResult }> {
  const rejected = await asWorker(member, async (tx) => {
    const row = await loadCall(tx, member, callId);
    const rows = await tx.$queryRaw<{ meta_call_id: string }[]>`
      UPDATE whatsapp_calls SET status = 'rejected', ended_at = now(), sdp_offer = NULL, sdp_answer = NULL, answered_by = NULL,
        last_event_at = GREATEST(last_event_at, now()), updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing'
        AND sdp_answer IS NULL
        AND (answered_by IS NULL OR answered_by = ${member.userId}::uuid
          OR updated_at < now() - make_interval(secs => ${CLAIM_TTL_SECONDS}::int))
      RETURNING meta_call_id`;
    if (!rows[0]) return null;
    // Same transaction: a decline is never on record without who declined it.
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${member.accountId}::uuid, ${member.userId}::uuid, 'whatsapp.call_rejected', ${callId}, '{}'::jsonb)`;
    return { metaCallId: rows[0].meta_call_id, configId: row.whatsapp_config_id };
  });
  if (!rejected) throw await refusal(member, callId);

  let meta: MetaResult;
  try {
    const number = await numberToken(member, rejected.configId);
    await client.callAction({ ...number, callId: rejected.metaCallId, action: 'reject' });
    meta = 'ok';
  } catch (error) {
    meta = error instanceof CallError ? 'skipped' : metaOutcome(error);
  }
  log('reject', callId, meta);
  return { status: 'rejected', meta };
}

export type HangupResult = { status: 'ending' | 'released' | 'ended' | 'uncertain' };

/** A refused terminate that is about our token, permission or rate limit says nothing about the call itself. */
function refusalIsAboutUs(error: unknown): boolean {
  if (!(error instanceof MetaApiError)) return true;
  const code = error.code ?? 0;
  return [401, 403, 429].includes(error.httpStatus) || TRANSIENT_REFUSAL_CODES.has(code) || code === 10 || code === 190
    || (code >= 200 && code <= 299);
}

/** Whether this member leads the call through a live bridge it was handed over on (v2.0-h). */
async function leadsCall(tx: TenantTransaction, member: Member, callId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM whatsapp_call_bridges WHERE account_id = ${member.accountId}::uuid AND call_id = ${callId}::uuid
      AND status = 'live' AND guest_user_id = ${member.userId}::uuid AND owner_user_id = ${member.userId}::uuid`;
  return rows.length > 0;
}

/**
 * Meta refused to end the call. An accepted call it will not end is already over: close the row as unknown with
 * ended_by left NULL, so its terminate webhook, if it still comes, can fill in the real end (state.ts). A ringing
 * row with an answer on its way may simply not be accepted yet: unclear, and End can be pressed again; once the
 * accept can no longer be running, it is closed the same way.
 */
async function settleRefusedHangup(member: Member, callId: string, wasAccepted: boolean, bridgeOwner: boolean): Promise<HangupResult> {
  return asWorker(member, async (tx) => {
    const row = await loadCall(tx, member, callId, true, 'any');
    if (terminal(row.status)) return { status: 'ended' };
    if (bridgeOwner ? !await leadsCall(tx, member, callId) : (row.answered_by !== member.userId || (row.status === 'ringing' && !row.accept_dispatched))) return { status: 'released' };
    // Accepted only after Meta refused: the call is live now, so this End did not count.
    if (row.status === 'accepted' && !wasAccepted) return { status: 'uncertain' };
    const closed = await tx.$executeRaw`
      UPDATE whatsapp_calls SET status = 'unknown', ended_at = now(), sdp_offer = NULL, sdp_answer = NULL, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid
        AND (status = 'accepted' OR updated_at < now() - make_interval(secs => ${ACCEPT_SETTLE_SECONDS}::int))`;
    return { status: closed === 1 ? 'ended' : 'uncertain' };
  });
}

/**
 * Rule 5: only the member who answered (or placed the call, v2.0-c) may hang up; Meta is asked once and its terminate
 * webhook ends the row. bridgeOwner (v2.0-h): the member leads a live call that was handed over to them.
 */
export async function hangupCall(
  member: Member, callId: string, client: CallMetaClient = defaultClient, opts: { bridgeOwner?: boolean } = {},
): Promise<HangupResult> {
  const { row, leads } = await asWorker(member, async (tx) => {
    const loaded = await loadCall(tx, member, callId, false, 'any');
    return { row: loaded, leads: opts.bridgeOwner === true && await leadsCall(tx, member, callId) };
  });
  if (terminal(row.status)) return { status: 'ended' };
  if (opts.bridgeOwner) {
    if (row.status !== 'accepted') return { status: 'ended' };
    // Taken off the call, or the call was taken back, since the button was pressed.
    if (!leads) throw new CallError('not_found', 404);
  } else if (row.answered_by !== member.userId) throw new CallError('not_found', 404);
  if (row.status === 'ringing' && !row.accept_dispatched) {
    await releaseClaim(member, callId);
    return { status: 'released' };
  }
  // Meta has not told us its id for this call yet, so there is nothing to name in a terminate.
  if (row.meta_call_id.startsWith('pending/')) return { status: 'uncertain' };
  const number = await numberToken(member, row.whatsapp_config_id);
  try {
    await client.callAction({ ...number, callId: row.meta_call_id, action: 'terminate' });
    log('hangup', callId, 'ok');
    return { status: 'ending' };
  } catch (error) {
    const outcome = metaOutcome(error);
    log('hangup', callId, outcome);
    if (outcome !== 'refused' || refusalIsAboutUs(error)) return { status: 'uncertain' };
    return settleRefusedHangup(member, callId, row.status === 'accepted', opts.bridgeOwner === true);
  }
}

export interface ActiveContact { id: string; name: string | null; phone: string | null }
export interface ActiveNumber { id: string; label: string }
export interface RingingCall {
  id: string; started_at: string; conversation_id: string | null; contact: ActiveContact | null; number: ActiveNumber;
}
export interface MyCall extends RingingCall {
  status: 'connecting' | 'live';
  accepted_at: string | null;
  /** v2.0-c: set on a call this member placed. */
  direction?: 'outbound';
}
export type WatchedCall = RingingCall & { ringing_for: string | null };
export type ActiveCalls = { enabled: false } | {
  enabled: true; ringing: RingingCall[]; mine: MyCall[];
  /** v2.0-h, owner and admin only: calls that ring for someone else. */
  watching: WatchedCall[];
  /** v2.0-h, joining a live call: false and empty while WHATSAPP_CALL_BRIDGE_ENABLED is off. */
  bridge_enabled: boolean; invites: BridgeInvite[]; bridges: BridgeInfo[];
};

/** What shape() needs of a call, its contact and its number. */
export interface CallShapeRow {
  id: string; started_at: Date; conversation_id: string | null;
  contact_id: string | null; contact_name: string | null; contact_phone: string | null; number_id: string; number_label: string | null;
}

interface ActiveRow {
  id: string; direction: 'inbound' | 'outbound'; status: CallStatus; started_at: Date; accepted_at: Date | null; conversation_id: string | null;
  contact_id: string | null; contact_name: string | null; contact_phone: string | null;
  answered_by: string | null; dispatched: boolean; fresh_claim: boolean; recent: boolean;
  assignee_id: string | null; assignee_ready: boolean; number_id: string; number_label: string | null;
  ring_user_ids: string[] | null; redirect_ready: boolean; ringing_for: string | null;
}

const ACTIVE_LIMIT = 20;

/** Ringing calls this member should hear and the member's own calls. Never returns SDP or Meta's call id. */
export async function listActiveCalls(member: Member): Promise<ActiveCalls> {
  let acknowledges = false;
  const active = await asWorker(member, async (tx): Promise<ActiveCalls> => {
    const enabled = await tx.$queryRaw<{ enabled: boolean }[]>(Prisma.sql`
      SELECT (${mayCallSql(member)} AND EXISTS (SELECT 1 FROM whatsapp_call_settings s
        WHERE s.account_id = ${member.accountId}::uuid AND s.calling_enabled
          AND member_channel_allows(s.account_id, ${member.userId}::uuid, ${member.role}, 'whatsapp', s.whatsapp_config_id, NULL)
      )) AS enabled`);
    if (!enabled[0]?.enabled) return { enabled: false };
    const rows = await tx.$queryRaw<ActiveRow[]>(Prisma.sql`
      SELECT c.id::text AS id, c.direction, c.status, c.started_at, c.accepted_at, c.conversation_id::text AS conversation_id,
        c.contact_id::text AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone,
        c.answered_by::text AS answered_by, (c.sdp_answer IS NOT NULL) AS dispatched,
        (c.answered_by IS NOT NULL AND c.updated_at > now() - make_interval(secs => ${CLAIM_TTL_SECONDS}::int)) AS fresh_claim,
        (c.started_at > now() - make_interval(secs => ${RING_TIMEOUT_SECONDS}::int)) AS recent,
        cv.assigned_agent_id::text AS assignee_id, ${assigneeReadySql('cv', 'c')} AS assignee_ready,
        c.ring_user_ids::text[] AS ring_user_ids, sent.ready AS redirect_ready,
        (SELECT p.full_name FROM profiles p
          WHERE p.user_id = CASE WHEN sent.ready THEN c.ring_user_ids[1] ELSE cv.assigned_agent_id END LIMIT 1) AS ringing_for,
        w.id::text AS number_id, COALESCE(NULLIF(w.display_name, ''), w.display_phone_number, w.phone_number_id) AS number_label
      FROM whatsapp_calls c
      JOIN whatsapp_config w ON w.account_id = c.account_id AND w.id = c.whatsapp_config_id
      LEFT JOIN conversations cv ON cv.account_id = c.account_id AND cv.id = c.conversation_id
      LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
      CROSS JOIN LATERAL (SELECT ${redirectReadySql('c')} AS ready) sent
      WHERE c.account_id = ${member.accountId}::uuid AND ((c.direction = 'inbound' AND c.status IN ('ringing', 'accepted'))
          OR (c.direction = 'outbound' AND c.status IN ('dialing', 'accepted') AND c.answered_by = ${member.userId}::uuid))
        AND member_channel_allows(c.account_id, ${member.userId}::uuid, ${member.role}, 'whatsapp', c.whatsapp_config_id, NULL)
        AND (c.answered_by = ${member.userId}::uuid
          OR (c.status = 'ringing' AND c.sdp_answer IS NULL AND c.started_at > now() - make_interval(secs => ${RING_TIMEOUT_SECONDS}::int)
            AND EXISTS (SELECT 1 FROM whatsapp_call_settings s WHERE s.account_id = c.account_id
              AND s.whatsapp_config_id = c.whatsapp_config_id AND s.calling_enabled)))
      ORDER BY c.started_at
      LIMIT ${ACTIVE_LIMIT}`);
    const mask = await loadPhoneMask(tx, member);
    const shape = (row: CallShapeRow): RingingCall => ({
      id: row.id,
      started_at: row.started_at.toISOString(),
      conversation_id: row.conversation_id,
      contact: row.contact_id ? {
        id: row.contact_id,
        name: row.contact_name?.trim() || null,
        phone: row.contact_phone ? (mask ? String(maskContactIdentifier(row.contact_phone)) : row.contact_phone) : null,
      } : null,
      number: { id: row.number_id, label: row.number_label ?? '' },
    });
    const ringing: RingingCall[] = [];
    const mine: MyCall[] = [];
    const watching: WatchedCall[] = [];
    for (const row of rows) {
      const ownClaim = row.answered_by === member.userId;
      const outbound = row.direction === 'outbound';
      if (ownClaim && (outbound || row.status === 'accepted' || row.dispatched)) {
        mine.push({
          ...shape(row), status: row.status === 'accepted' ? 'live' : 'connecting', accepted_at: row.accepted_at?.toISOString() ?? null,
          ...(outbound ? { direction: 'outbound' as const } : {}),
        });
        continue;
      }
      if (row.status !== 'ringing' || row.dispatched || !row.recent) continue;
      if (row.fresh_claim && !ownClaim) continue;
      if (!ringsFor({
        userId: member.userId, assigneeId: row.assignee_id, assigneeReady: row.assignee_ready,
        ringUserIds: row.ring_user_ids, redirectReady: row.redirect_ready,
      })) {
        if (!ownClaim && hasMinRole(member.role, 'admin')) watching.push({ ...shape(row), ringing_for: row.ringing_for?.trim() || null });
        continue;
      }
      ringing.push(shape(row));
      acknowledges ||= row.assignee_id === member.userId || (row.ring_user_ids ?? []).includes(member.userId);
    }
    const bridging = callBridgeEnabled();
    const { invites, bridges } = bridging ? await listBridgeState(tx, member, shape) : { invites: [], bridges: [] };
    return { enabled: true, ringing, mine, watching, bridge_enabled: bridging, invites, bridges };
  });
  if (acknowledges) await acknowledgeRing(member);
  return active;
}

/**
 * fix-j: this member's browser has a call that rings for them, so it keeps ringing for them alone (ring-targets.ts).
 * Only renews the presence of a member who is online: never creates it, never ends an away. Nor, with
 * AGENT_STATUS_V2_ENABLED (v3.0-d), of one outside their shift, as with their heartbeat (rpc.ts): they stay offline and
 * the call goes on to the others. Best effort: the poll answers either way.
 */
async function acknowledgeRing(member: Member): Promise<void> {
  if (isDryRun()) return;
  try {
    await asWorker(member, async (tx) => {
      if (agentStatusV2Enabled() && !(await isOpen(tx, member.accountId, { kind: 'member', userId: member.userId }))) return;
      await tx.$executeRaw`
      UPDATE member_presence SET last_seen_at = now()
      WHERE account_id = ${member.accountId}::uuid AND user_id = ${member.userId}::uuid AND status = 'online'
        AND last_seen_at < now() - make_interval(secs => ${RING_ACK_TOUCH_SECONDS}::int)`;
    });
  } catch {
    console.warn('[calls] ring ack', { outcome: 'failed' });
  }
}
