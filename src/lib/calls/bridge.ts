/**
 * Joining a live call and handing it over (v2.0-h). Server only; the routes have checked the bridge switch, session, role,
 * CSRF, calls.use and the rate limits.
 *
 * The Meta leg stays in the browser of the member who answered or placed the call (the host). One teammate (the guest)
 * connects to that browser, which mixes the sound; this file only carries the two browsers' descriptions and keeps who leads
 * the call. The guest's offer is readable by the host while 'joining', the host's answer by the guest while 'answered',
 * nobody else and at no other time (also CHECKs). Meta is never told: the one Meta request here is the hang-up by a member
 * the call was handed to, which follows hangupCall's ask-once rule.
 *
 * Rows are worker-role only, with account_id pinned in every statement. A bridge closes with its call through a database
 * trigger. Logs carry the bridge id and an outcome: never SDP, relay credentials or names.
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { effectiveBridgeStatus, OPEN_BRIDGE, type BridgeRole, type BridgeStatus } from './bridge-state';
import { asWorker, hangupCall, loadCall, type CallMetaClient, type HangupResult, type Member } from './call-actions';
import { CallError } from './errors';
import { parseIceServers, type IceServer } from './ice';
import { BRIDGE_INVITE_TTL_SECONDS, BRIDGE_JOIN_TTL_SECONDS } from './limits';
import { eligibleMemberSql } from './ring-targets';
import { mintTurnServers, type TurnServer } from './turn';

interface BridgeRow {
  id: string; call_id: string; host_user_id: string; guest_user_id: string; owner_user_id: string; status: BridgeStatus;
  sdp_offer: string | null; sdp_answer: string | null; expires_at: Date; handed_over_at: Date | null;
}

function log(event: string, bridgeId: string, outcome: string): void {
  console.warn(`[calls] bridge ${event}`, { bridge: bridgeId, outcome });
}

async function audit(tx: TenantTransaction, member: Member, action: string, callId: string, metadata: Record<string, unknown>): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (${member.accountId}::uuid, ${member.userId}::uuid, ${action}, ${callId}, ${JSON.stringify(metadata)}::jsonb)`;
}

/** The bridge when the member is on it (in the asked role); anyone else, other workspaces included, gets not_found. */
async function loadBridge(tx: TenantTransaction, member: Member, bridgeId: string, as?: BridgeRole): Promise<BridgeRow & { role: BridgeRole }> {
  const [row] = await tx.$queryRaw<BridgeRow[]>`
    SELECT id::text AS id, call_id::text AS call_id, host_user_id::text AS host_user_id, guest_user_id::text AS guest_user_id,
      owner_user_id::text AS owner_user_id, status, sdp_offer, sdp_answer, expires_at, handed_over_at
    FROM whatsapp_call_bridges
    WHERE account_id = ${member.accountId}::uuid AND id = ${bridgeId}::uuid
      AND (host_user_id = ${member.userId}::uuid OR guest_user_id = ${member.userId}::uuid)`;
  const role: BridgeRole = row?.host_user_id === member.userId ? 'host' : 'guest';
  if (!row || (as && as !== role)) throw new CallError('not_found', 404);
  return { ...row, role };
}

/** The member on a live call asks one online teammate to join it. */
export async function inviteToCall(member: Member, callId: string, guestUserId: string): Promise<{ bridge_id: string; expires_at: string }> {
  const invite = await asWorker(member, async (tx) => {
    const call = await loadCall(tx, member, callId, true, 'any');
    if (call.status !== 'accepted' || call.answered_by !== member.userId) throw new CallError('not_found', 404);
    const [{ eligible }] = await tx.$queryRaw<{ eligible: boolean }[]>(Prisma.sql`
      SELECT (${guestUserId}::uuid <> ${member.userId}::uuid
        AND ${eligibleMemberSql(Prisma.sql`${guestUserId}::uuid`, 'c', { online: true })}) AS eligible
      FROM whatsapp_calls c WHERE c.account_id = ${member.accountId}::uuid AND c.id = ${callId}::uuid`);
    if (!eligible) throw new CallError('target_unavailable', 409);
    await tx.$executeRaw`
      UPDATE whatsapp_call_bridges b SET status = 'expired', sdp_offer = NULL, sdp_answer = NULL, ended_at = now(), updated_at = now()
      WHERE b.account_id = ${member.accountId}::uuid AND (b.call_id = ${callId}::uuid OR b.guest_user_id = ${guestUserId}::uuid)
        AND b.status IN ('invited', 'joining', 'answered') AND b.expires_at <= now()`;
    // The trigger closes a bridge with its call, but not when the call was ended by hand under a role that RLS keeps from
    // this table: such a row would be in the guest's way for good.
    await tx.$executeRaw`
      UPDATE whatsapp_call_bridges b SET status = 'ended', sdp_offer = NULL, sdp_answer = NULL, ended_at = now(), updated_at = now()
      WHERE b.account_id = ${member.accountId}::uuid AND (b.call_id = ${callId}::uuid OR b.guest_user_id = ${guestUserId}::uuid)
        AND b.status IN ('invited', 'joining', 'answered', 'live')
        AND NOT EXISTS (SELECT 1 FROM whatsapp_calls c WHERE c.account_id = b.account_id AND c.id = b.call_id AND c.status = 'accepted')`;
    // The partial unique indexes decide: one guest per call, one call per guest.
    const [row] = await tx.$queryRaw<{ id: string; expires_at: Date }[]>`
      INSERT INTO whatsapp_call_bridges(account_id, call_id, host_user_id, guest_user_id, owner_user_id, expires_at)
      VALUES (${member.accountId}::uuid, ${callId}::uuid, ${member.userId}::uuid, ${guestUserId}::uuid, ${member.userId}::uuid,
        now() + make_interval(secs => ${BRIDGE_INVITE_TTL_SECONDS}::int))
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id, expires_at`;
    if (!row) throw new CallError('bridge_exists', 409);
    await audit(tx, member, 'whatsapp.call_bridge_invited', callId, { to: guestUserId });
    return row;
  });
  log('invite', invite.id, 'invited');
  return { bridge_id: invite.id, expires_at: invite.expires_at.toISOString() };
}

export interface BridgeSession { status: BridgeStatus; role: BridgeRole; handed_over: boolean; sdp_offer: string | null; sdp_answer: string | null }

export async function bridgeSession(member: Member, bridgeId: string): Promise<BridgeSession> {
  const row = await asWorker(member, (tx) => loadBridge(tx, member, bridgeId));
  const status = effectiveBridgeStatus(row, new Date());
  return {
    status, role: row.role, handed_over: row.handed_over_at !== null,
    sdp_offer: row.role === 'host' && status === 'joining' ? row.sdp_offer : null,
    sdp_answer: row.role === 'guest' && status === 'answered' ? row.sdp_answer : null,
  };
}

/** STUN servers plus relay credentials made for this bridge, for the two members on it while it is open. */
export async function bridgeIce(member: Member, bridgeId: string): Promise<(IceServer | TurnServer)[]> {
  const row = await asWorker(member, (tx) => loadBridge(tx, member, bridgeId));
  if (!OPEN_BRIDGE.includes(effectiveBridgeStatus(row, new Date()))) throw new CallError('bridge_expired', 409);
  return [...parseIceServers(), ...mintTurnServers({ bridgeId: row.id })];
}

/** The guest accepts with its browser's offer. */
export async function joinBridge(member: Member, bridgeId: string, sdpOffer: string): Promise<void> {
  const joined = await asWorker(member, async (tx) => {
    const row = await loadBridge(tx, member, bridgeId, 'guest');
    // calls.use and access to the call's number, as they are now.
    await loadCall(tx, member, row.call_id, false, 'any');
    return tx.$executeRaw`
      UPDATE whatsapp_call_bridges b SET status = 'joining', sdp_offer = ${sdpOffer}, updated_at = now(),
        expires_at = now() + make_interval(secs => ${BRIDGE_JOIN_TTL_SECONDS}::int)
      WHERE b.account_id = ${member.accountId}::uuid AND b.id = ${bridgeId}::uuid AND b.guest_user_id = ${member.userId}::uuid
        AND b.status = 'invited' AND b.expires_at > now()
        AND EXISTS (SELECT 1 FROM whatsapp_calls c WHERE c.account_id = b.account_id AND c.id = b.call_id AND c.status = 'accepted')`;
  });
  log('join', bridgeId, joined === 1 ? 'joining' : 'expired');
  if (joined !== 1) throw new CallError('bridge_expired', 409);
}

/** The host's browser answers the guest's offer, once. */
export async function answerBridge(member: Member, bridgeId: string, sdpAnswer: string): Promise<void> {
  const answered = await asWorker(member, async (tx) => {
    await loadBridge(tx, member, bridgeId, 'host');
    return tx.$executeRaw`
      UPDATE whatsapp_call_bridges SET status = 'answered', sdp_offer = NULL, sdp_answer = ${sdpAnswer}, updated_at = now(),
        expires_at = now() + make_interval(secs => ${BRIDGE_JOIN_TTL_SECONDS}::int)
      WHERE account_id = ${member.accountId}::uuid AND id = ${bridgeId}::uuid AND host_user_id = ${member.userId}::uuid
        AND status = 'joining' AND expires_at > now()`;
  });
  log('answer', bridgeId, answered === 1 ? 'answered' : 'refused');
  if (answered !== 1) throw new CallError('bridge_state', 409);
}

/** The guest has applied the answer: the descriptions are gone from here on. Asking again changes nothing. */
export async function markBridgeLive(member: Member, bridgeId: string): Promise<void> {
  const status = await asWorker(member, async (tx) => {
    const row = await loadBridge(tx, member, bridgeId, 'guest');
    const count = await tx.$executeRaw`
      UPDATE whatsapp_call_bridges SET status = 'live', sdp_answer = NULL, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${bridgeId}::uuid AND guest_user_id = ${member.userId}::uuid
        AND status = 'answered' AND expires_at > now()`;
    if (count === 1) await audit(tx, member, 'whatsapp.call_bridge_joined', row.call_id, {});
    return count === 1 ? 'live' : row.status;
  });
  log('live', bridgeId, status);
  if (status !== 'live') throw new CallError('bridge_state', 409);
}

/** Decline, cancel, leave or remove. Already closed: nothing changes. The call itself goes on with the host, who leads it again. */
export async function leaveBridge(member: Member, bridgeId: string): Promise<void> {
  const closed = await asWorker(member, async (tx) => {
    await loadBridge(tx, member, bridgeId);
    const [row] = await tx.$queryRaw<{ call_id: string; host_user_id: string; handed_over: boolean }[]>`
      UPDATE whatsapp_call_bridges
      SET status = CASE WHEN status = 'invited' AND guest_user_id = ${member.userId}::uuid THEN 'declined' ELSE 'ended' END,
        sdp_offer = NULL, sdp_answer = NULL, ended_at = now(), updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${bridgeId}::uuid AND status IN ('invited', 'joining', 'answered', 'live')
      RETURNING call_id::text AS call_id, host_user_id::text AS host_user_id, (handed_over_at IS NOT NULL) AS handed_over`;
    if (row?.handed_over) await audit(tx, member, 'whatsapp.call_handed_back', row.call_id, { to: row.host_user_id });
    return !!row;
  });
  if (closed) log('leave', bridgeId, 'closed');
}

/** The host makes the guest the one who leads the call (and may end it). The host's tab still carries the sound. */
export async function handOverCall(member: Member, callId: string): Promise<void> {
  const bridgeId = await asWorker(member, async (tx) => {
    await loadCall(tx, member, callId, false, 'any');
    const [row] = await tx.$queryRaw<{ id: string; guest_user_id: string }[]>`
      UPDATE whatsapp_call_bridges SET owner_user_id = guest_user_id, handed_over_at = now(), updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND call_id = ${callId}::uuid AND host_user_id = ${member.userId}::uuid
        AND status = 'live' AND owner_user_id = host_user_id
      RETURNING id::text AS id, guest_user_id::text AS guest_user_id`;
    if (!row) throw new CallError('bridge_state', 409);
    await audit(tx, member, 'whatsapp.call_handed_over', callId, { to: row.guest_user_id });
    return row.id;
  });
  log('handover', bridgeId, 'done');
}

/** End call, pressed by the member it was handed to. Meta is asked once; an unclear result is shown, never re-sent. */
export async function hangupAsBridgeOwner(member: Member, bridgeId: string, client?: CallMetaClient): Promise<HangupResult> {
  const row = await asWorker(member, (tx) => loadBridge(tx, member, bridgeId, 'guest'));
  if (row.status !== 'live' || row.owner_user_id !== member.userId) throw new CallError('not_found', 404);
  return hangupCall(member, row.call_id, client, { bridgeOwner: true });
}
