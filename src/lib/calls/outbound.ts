/**
 * Calling the customer (v2.0-c). Server only; callers have checked the outbound switch, session, role, CSRF,
 * calls.use and the rate limits.
 *
 * Outbound intent (never redialled): the 'dialing' row commits first, then Meta is asked once through dispatchOnce.
 * The browser makes the row's id, so a repeated request finds the row and dials nothing. Until Meta answers,
 * meta_call_id is 'pending/<id>', which no webhook can name. A 4xx marks the call failed; anything unclear marks it
 * 'unknown' with ended_by NULL, so a late terminate webhook can still settle it; if a webhook shows instead that Meta did
 * place it, the call nobody is on is ended once (lib/whatsapp/calling/orphan-call). A webhook that arrived before the
 * unclear result proves the call was placed, so it simply goes on.
 * answered_by is the member who placed the call. The SDP offer is not stored; Meta's answer is returned to the
 * caller only. Logs carry the call id and an outcome.
 */
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withTenant } from '@/lib/db/tenant';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { initiateCall } from '@/lib/whatsapp/calling/meta-calls';
import { callRefusal, loadPermissionContext, refuse } from '@/lib/whatsapp/calling/permissions';
import type { CallStatus } from '@/lib/whatsapp/calling/state';
import { asWorker, mayCallSql, numberToken, type Member } from './call-actions';
import { CallError } from './errors';
import { isValidSdpOffer } from './sdp';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Meta: the customer has not given (or has taken back) permission to be called. */
const NO_PERMISSION_CODE = 138006;

export interface OutboundMetaClient { initiateCall: typeof initiateCall }
const defaultClient: OutboundMetaClient = { initiateCall };

export interface PlaceResult { id: string; status: 'dialing' | 'uncertain' }

function log(callId: string, outcome: string): void {
  console.warn('[calls] place', { call: callId, outcome });
}

export async function placeCall(
  member: Member, input: { callId: string; conversationId: string; sdpOffer: string }, client: OutboundMetaClient = defaultClient,
): Promise<PlaceResult> {
  const { callId, conversationId, sdpOffer } = input;
  if (!UUID.test(callId) || !UUID.test(conversationId) || !isValidSdpOffer(sdpOffer)) throw new CallError('invalid', 400);
  const { accountId, userId } = member;
  const ctx = await withTenant(member, async (tx) => {
    const [{ allowed }] = await tx.$queryRaw<{ allowed: boolean }[]>`SELECT ${mayCallSql(member)} AS allowed`;
    if (!allowed) throw new CallError('not_found', 404);
    // The conversation must be visible to the member, which includes access to its number.
    const loaded = await loadPermissionContext(tx, accountId, conversationId);
    if (await manualReplyBlockIn(tx, accountId)) throw refuse('workspace_blocked');
    return loaded;
  });
  const refusal = callRefusal(ctx.facts);
  if (refusal) throw refuse(refusal);
  const number = await numberToken(member, ctx.configId);

  const claimed = await asWorker(member, async (tx) => {
    // One at a time per member, so two tabs cannot both pass the check below.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`call-place:${accountId}:${userId}`}, 0))`;
    // ON CONFLICT covers a repeated id and another member's live call to the same contact (partial unique index).
    return tx.$executeRaw`
      INSERT INTO whatsapp_calls (id, account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, conversation_id,
        answered_by, started_at, last_event_at)
      SELECT ${callId}::uuid, ${accountId}::uuid, ${ctx.configId}::uuid, 'pending/' || ${callId}::uuid::text, 'outbound', 'dialing',
        ${ctx.contactId}::uuid, ${conversationId}::uuid, ${userId}::uuid, now(), now()
      WHERE NOT EXISTS (SELECT 1 FROM whatsapp_calls o WHERE o.account_id = ${accountId}::uuid AND o.answered_by = ${userId}::uuid
        AND (o.status IN ('dialing', 'accepted') OR (o.status = 'ringing' AND o.sdp_answer IS NOT NULL)))
      ON CONFLICT DO NOTHING`;
  });
  if (claimed !== 1) throw new CallError('busy', 409);

  let metaCallId: string;
  try {
    // Committed: the call is on record before Meta is asked. One POST; no other spelling of the number is tried.
    ({ callId: metaCallId } = await dispatchOnce(accountId, `call:${callId}`, () =>
      client.initiateCall({ ...number, to: ctx.target!, sdpOffer, opaque: callId })));
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      const placed = await asWorker(member, async (tx) => {
        const closed = await tx.$executeRaw`
          UPDATE whatsapp_calls SET status = 'unknown', ended_at = now(), sdp_answer = NULL, updated_at = now()
          WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND status = 'dialing' AND meta_call_id = 'pending/' || id::text`;
        if (closed) return false;
        const [row] = await tx.$queryRaw<{ placed: boolean }[]>`
          SELECT meta_call_id NOT LIKE 'pending/%' AS placed FROM whatsapp_calls WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid`;
        return row?.placed === true;
      });
      log(callId, placed ? 'ok_by_webhook' : 'uncertain');
      return { id: callId, status: placed ? 'dialing' : 'uncertain' };
    }
    // dispatchOnce hands back any other error only when nothing was placed.
    log(callId, 'refused');
    const code = error instanceof MetaApiError ? error.code ?? null : null;
    await asWorker(member, async (tx) => {
      await tx.$executeRaw`
        UPDATE whatsapp_calls SET status = 'failed', ended_at = now(), error_code = ${code}::int, sdp_answer = NULL, updated_at = now()
        WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND status = 'dialing'`;
      if (code === NO_PERMISSION_CODE) {
        await tx.$executeRaw`
          UPDATE whatsapp_call_permissions SET status = 'none', is_permanent = false, expires_at = NULL, updated_at = now()
          WHERE account_id = ${accountId}::uuid AND whatsapp_config_id = ${ctx.configId}::uuid AND contact_id = ${ctx.contactId}::uuid
            AND status = 'granted' AND updated_at <= ${ctx.readAt}::timestamptz`;
      }
    });
    if (code === NO_PERMISSION_CODE) throw refuse('no_permission');
    throw new CallError('refused', 422, code ?? undefined);
  }
  // The connect webhook may have stored the id already.
  await asWorker(member, (tx) => tx.$executeRaw`
    UPDATE whatsapp_calls SET meta_call_id = ${metaCallId}, updated_at = now()
    WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND meta_call_id = 'pending/' || id::text`);
  log(callId, 'ok');
  return { id: callId, status: 'dialing' };
}

/** Where a call this member placed stands. The only read that returns Meta's SDP answer, and only to its caller. */
export async function getOutboundSession(member: Member, callId: string): Promise<{ status: CallStatus; sdp_answer: string | null }> {
  const [row] = await asWorker(member, (tx) => tx.$queryRaw<{ status: CallStatus; sdp_answer: string | null }[]>`
    SELECT status, CASE WHEN status IN ('dialing', 'accepted') THEN sdp_answer END AS sdp_answer FROM whatsapp_calls
    WHERE account_id = ${member.accountId}::uuid AND id = ${callId}::uuid AND direction = 'outbound' AND answered_by = ${member.userId}::uuid`);
  if (!row) throw new CallError('not_found', 404);
  return row;
}
