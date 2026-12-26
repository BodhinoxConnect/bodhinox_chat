/**
 * Sending a ringing call to a teammate (v2.0-h). Server only; the routes have checked the session, role, CSRF, calls.use
 * and the rate limit, and loadCall checks number access again (another workspace's call id is not_found).
 *
 * A redirect only changes who the call rings for in our app. Meta is not told anything, so there is no outbound intent and
 * nothing to re-send. If everyone it was sent to goes offline the normal ring rule applies again (ring-targets.ts).
 */
import { Prisma } from '@prisma/client';
import { hasMinRole } from '@/lib/auth/roles';
import { asWorker, loadCall, refusal, type Member } from './call-actions';
import { CallError } from './errors';
import { CLAIM_TTL_SECONDS, MAX_RING_TARGETS } from './limits';
import { assigneeReadySql, eligibleMemberSql, firstRingSql, redirectReadySql, ringsFor } from './ring-targets';

export interface CallTarget { user_id: string; name: string | null; online: boolean }

const TARGETS_LIMIT = 50;

/** The other members who may take calls on this call's number, online first. */
export async function listCallTargets(member: Member, callId: string): Promise<CallTarget[]> {
  return asWorker(member, async (tx) => {
    const call = await loadCall(tx, member, callId, false, 'any');
    if (call.status !== 'ringing' && call.status !== 'accepted') throw new CallError('not_found', 404);
    return tx.$queryRaw<CallTarget[]>(Prisma.sql`
      SELECT * FROM (
        SELECT tm.user_id::text AS user_id, NULLIF(btrim(p.full_name), '') AS name,
          ${eligibleMemberSql(Prisma.sql`tm.user_id`, 'c', { online: true })} AS online
        FROM whatsapp_calls c
        JOIN account_memberships tm ON tm.account_id = c.account_id AND tm.user_id <> ${member.userId}::uuid
        LEFT JOIN profiles p ON p.user_id = tm.user_id
        WHERE c.account_id = ${member.accountId}::uuid AND c.id = ${callId}::uuid
          AND ${eligibleMemberSql(Prisma.sql`tm.user_id`, 'c', { online: false })}) t
      ORDER BY online DESC, name NULLS LAST, user_id
      LIMIT ${TARGETS_LIMIT}`);
  });
}

/**
 * Ring only these members; `take` (owner and admin) rings the caller. Allowed for owner, admin and whoever the call rings
 * for now; not_found for anyone else. Refused once an answer is on its way, a teammate is answering, or the call ended.
 */
export async function redirectCall(member: Member, callId: string, input: { userIds: string[] } | { take: true }): Promise<void> {
  const take = 'take' in input;
  const userIds = take ? [member.userId] : [...new Set(input.userIds.map((id) => id.toLowerCase()))];
  if (!userIds.length || userIds.length > MAX_RING_TARGETS) throw new CallError('invalid', 400);
  const sent = await asWorker(member, async (tx) => {
    await loadCall(tx, member, callId, true);
    const [call] = await tx.$queryRaw<{
      assignee_id: string | null; assignee_ready: boolean; ring_user_ids: string[] | null; redirect_ready: boolean; eligible: number;
    }[]>(Prisma.sql`
      SELECT (${firstRingSql('cv', 'c')})::text AS assignee_id, ${assigneeReadySql('cv', 'c')} AS assignee_ready,
        c.ring_user_ids::text[] AS ring_user_ids, ${redirectReadySql('c')} AS redirect_ready,
        (SELECT count(*)::int FROM unnest(${userIds}::uuid[]) AS target(id)
          WHERE ${eligibleMemberSql(Prisma.sql`target.id`, 'c', { online: !take })}) AS eligible
      FROM whatsapp_calls c
      LEFT JOIN conversations cv ON cv.account_id = c.account_id AND cv.id = c.conversation_id
      WHERE c.account_id = ${member.accountId}::uuid AND c.id = ${callId}::uuid`);
    const ringsHere = ringsFor({
      userId: member.userId, assigneeId: call.assignee_id, assigneeReady: call.assignee_ready,
      ringUserIds: call.ring_user_ids, redirectReady: call.redirect_ready,
    });
    if (!hasMinRole(member.role, 'admin') && (take || !ringsHere)) throw new CallError('not_found', 404);
    if (call.eligible !== userIds.length) throw new CallError('target_unavailable', 409);
    const count = await tx.$executeRaw`
      UPDATE whatsapp_calls SET ring_user_ids = ${userIds}::uuid[], answered_by = NULL, updated_at = now()
      WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing'
        AND sdp_answer IS NULL
        AND (answered_by IS NULL OR answered_by = ${member.userId}::uuid
          OR updated_at < now() - make_interval(secs => ${CLAIM_TTL_SECONDS}::int))`;
    if (count !== 1) return false;
    // Same transaction: a redirect is never on record without who sent it and to whom.
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${member.accountId}::uuid, ${member.userId}::uuid, 'whatsapp.call_redirected', ${callId},
        ${JSON.stringify({ to: userIds, take })}::jsonb)`;
    return true;
  });
  if (!sent) throw await refusal(member, callId);
  console.warn('[calls] redirect', { call: callId, outcome: take ? 'taken' : 'sent' });
}
