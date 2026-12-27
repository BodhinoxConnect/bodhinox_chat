/**
 * What becomes of a wish to phone somebody (voice_call_requests) once its call has ended or was refused (ca3-c). Worker only, inside withTenant.
 *
 * Nobody is phoned again unless it is proven that the phone did not ring, or the call ended as busy, not answered or voicemail. Who answered is
 * never phoned again. Everything else is 'unclear': the number stays taken, and nothing here ever puts it back to 'waiting' without new proof.
 *
 * ONE LOCK ORDER for all of ca3-c: accounts, contacts, voice_calls, their tokens, voice_call_requests, outbound_intents, the wallet, its holds, and
 * the platform-wide live-call lock last. So whoever has a request and needs its call reads the call's id first, locks the call, then the request.
 *  - A new call's row is inserted while its request is locked (outbound-dial.ts): nobody else can see or wait for that row.
 *  - An erasure locks the contact and its calls, then deletes the requests, then the calls. It empties send records before all that, so an
 *    intent that somebody holds is skipped here, not waited for: its holder writes it, or the call goes anyway.
 *  - crm_merge_contacts may move the requests before the calls. PostgreSQL then ends one of the two; if it is the settling, clearLostDials() repeats it.
 *  - Nothing here asks for the live-call lock or the wallet.
 */
import { Prisma } from '@prisma/client';
import { errorName } from '@/lib/ai/log';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { REFUSED_BEFORE_SENDING } from '@/lib/jobs/dispatch';
import { lockCall } from './call-tokens';
import type { OutboundRefusal } from './outbound-gate';
import type { MoneyRefusal } from './wallet/hold';

const MINUTE = 60;
/** After the first, second and third dial. After the fourth nobody is phoned any more. */
export const DIAL_LADDER_SECONDS = [30 * MINUTE, 120 * MINUTE, 24 * 60 * MINUTE] as const;
/** So many starts may fail, all together. */
export const MAX_START_FAILURES = 5;
const LONG_WAIT = 30 * MINUTE;

type DialRefusal = OutboundRefusal | MoneyRefusal | NeverAgain | 'no_price' | 'not_configured' | 'contact_busy' | 'workspace_busy' | 'platform_busy' | 'expired';
/** A refusal before the phone was dialled: seconds until the next try, or null when the request ends. It counts neither as a dial nor as a failed start. */
const AFTER_REFUSAL: Record<DialRefusal, number | null> = {
  do_not_call: null, contact_blocked: null, no_number: null, number_unclear: null, number_is_ours: null, line_gone: null, expired: null, talked: null, call_gone: null,
  // On purpose: when the rules arrive, nothing old may start to dial.
  rules_missing: null,
  contact_busy: 2 * MINUTE, workspace_busy: 2 * MINUTE, platform_busy: 2 * MINUTE,
  paused: 5 * MINUTE, switch_off: 5 * MINUTE,
  channel_off: LONG_WAIT, line_off: LONG_WAIT, no_agent: LONG_WAIT, plan_off: LONG_WAIT, workspace_suspended: LONG_WAIT, lines_off: LONG_WAIT,
  line_not_active: LONG_WAIT, kyc_missing: LONG_WAIT, declaration_missing: LONG_WAIT, line_leaving: LONG_WAIT, kyc_stale: LONG_WAIT, rent_due: LONG_WAIT,
  no_trunk: LONG_WAIT, line_number_unclear: LONG_WAIT, wallet_off: LONG_WAIT, no_price: LONG_WAIT, no_balance: LONG_WAIT, spend_cap: LONG_WAIT,
  not_configured: LONG_WAIT,
};
const known = (code: string | null): code is DialRefusal => code !== null && Object.hasOwn(AFTER_REFUSAL, code);

/** The event of the last check: from here on the phone may have rung. Written under the call's lock, before the request goes out. */
export const DIAL_SENT_KEY = 'app:dial_sent';
/** dispatchOnce's key of one call's only dial. */
export const dialKey = (requestId: string, callId: string) => `voice-dial:${requestId}:${callId}`;

/**
 * Part 3 (the request) or 4 (the call) of a dial's send record `i`, or null when it is no id. Look such records up with starts_with(), never with LIKE: under
 * row security only that can use the index on the key, and LIKE reads every send of every workspace.
 */
export const dialKeyId = (part: 3 | 4) => {
  const text = Prisma.raw(`split_part(i.idempotency_key, ':', ${part})`);
  return Prisma.sql`CASE WHEN ${text} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' THEN left(${text}, 36)::uuid END`;
};

const HAS_DIAL_SENT = Prisma.sql`EXISTS (SELECT 1 FROM voice_call_events s WHERE s.account_id = c.account_id AND s.call_id = c.id AND s.event_key = ${DIAL_SENT_KEY})`;
/**
 * The phone of call `c` may have rung. "No event" proves the opposite only while the event would still be there: retention.ts deletes the events of a call,
 * seven days after its start at the earliest (a CHECK). So every older call counts as dialled.
 */
export const DIALLED = Prisma.sql`(c.started_at < now() - interval '6 days' OR ${HAS_DIAL_SENT})`;

/**
 * The phone of an unclear dial may still ring or talk: 900 s (MAX_CALL_SECONDS), 45 s of ringing, LiveKit's 60 s more, and some spare, counted from its send
 * record (`i` or `r` in the statement). THE ONE CLOCK for all that would free its number without proof: a person's decision (needs-review/review.ts), and a
 * contact that is gone (outbound-dial.ts). The hourly clean-up below waits for hours.
 */
export const phoneMayRing = (record: 'i' | 'r') => Prisma.sql`${Prisma.raw(record)}.created_at > now() - interval '20 minutes'`;

/**
 * Somebody answered call `c`: by the row, by an 'answered' that came too late to change it, or by the phone company, also when our service said busy.
 * Its proof can be there before its event is (provider-status.ts), and is an answer unless an event says otherwise. An answering machine is nobody.
 */
const REACHED = Prisma.sql`(c.end_reason IS DISTINCT FROM 'voicemail' AND (c.answered_at IS NOT NULL OR COALESCE(c.provider_duration_seconds, 0) > 0
  OR EXISTS (SELECT 1 FROM voice_call_events e WHERE e.account_id = c.account_id AND e.call_id = c.id AND (e.kind = 'answered' OR (e.source = 'provider' AND e.kind = 'ended')))
  OR (c.provider_confirmed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM voice_call_events e
    WHERE e.account_id = c.account_id AND e.call_id = c.id AND e.source = 'provider' AND e.kind IN ('not_answered', 'failed')))))`;

type NeverAgain = 'talked' | 'call_gone';
/**
 * Why this person may not be phoned again for this request, whatever its state says. 'talked': somebody answered any of its calls, not only the last one.
 * 'call_gone': a call that was dialled, its events or its send record are deleted, so nothing shows any more whether somebody answered. `attempts` counts
 * the dials, without those that LiveKit or the trunk refused (settle).
 */
export async function neverAgain(tx: TenantTransaction, accountId: string, requestId: string): Promise<NeverAgain | null> {
  const [row] = await tx.$queryRaw<{ talked: boolean; gone: boolean }[]>`SELECT COALESCE(bool_or(${REACHED}), false) AS talked,
      COALESCE(bool_or(c.id IS NULL AND i.status <> 'failed'), false)
        OR count(DISTINCT c.id) FILTER (WHERE ${HAS_DIAL_SENT} AND COALESCE(c.end_reason, '') NOT IN ('dial_refused', 'dial_failed'))
          < (SELECT r.attempts FROM voice_call_requests r WHERE r.account_id = ${accountId}::uuid AND r.id = ${requestId}::uuid) AS gone
    FROM outbound_intents i LEFT JOIN voice_calls c ON c.account_id = i.account_id AND c.id = ${dialKeyId(4)}
    WHERE i.account_id = ${accountId}::uuid AND starts_with(i.idempotency_key, ${`${accountId}:${dialKey(requestId, '')}`})`;
  if (row?.talked !== false) return 'talked';
  return row.gone === false ? null : 'call_gone';
}

export const DIAL_LOOKUP_JOB = 'voice.dial_lookup';
/** When the phone company is asked for its record of a dial (outbound-lookup.ts): so many minutes after the end of the call. */
export const DIAL_LOOK_MINUTES = [3, 10, 30, 55] as const;
/**
 * Queues one look, or nothing after the last. The end is in the key: the same end asked again (a person's click, the clean-up) adds nothing, and a call that
 * was opened again and ends anew gets its own looks. None begins 150 minutes after the end or later: clearLostDials() ends an unclear request after three hours.
 */
export async function queueDialLookup(tx: TenantTransaction, accountId: string, callId: string, look: number): Promise<void> {
  const minutes = DIAL_LOOK_MINUTES[look - 1];
  if (minutes === undefined) return;
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    SELECT ${DIAL_LOOKUP_JOB}, c.account_id, jsonb_build_object('callId', c.id::text, 'look', ${look}::int),
      'voice-dial-lookup:' || c.id::text || ':' || floor(extract(epoch FROM c.ended_at) * 1000)::bigint::text || ':' || ${look}::int::text,
      c.ended_at + make_interval(mins => ${minutes}::int), 5
    FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at > now() - interval '150 minutes'
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

type Next = { state: 'waiting'; seconds: number } | { state: 'done' | 'cancelled' };
/** Out of 'calling' and 'unclear' the number goes in the same statement. `dials` and `failures` are added. The caller has locked the request. */
export async function moveRequest(tx: TenantTransaction, accountId: string, requestId: string, next: Next, code: string | null, dials = 0, failures = 0): Promise<void> {
  const seconds = next.state === 'waiting' ? next.seconds : null;
  await tx.$executeRaw`UPDATE voice_call_requests SET state = ${next.state}, code = ${code}::text, phone_number = NULL,
      next_at = COALESCE(now() + make_interval(secs => ${seconds}::int), next_at), ended_at = CASE WHEN ${seconds}::int IS NULL THEN now() END,
      attempts = GREATEST(attempts + ${dials}::int, 0), start_failures = start_failures + ${failures}::int
    WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid`;
}

/** A refusal of a request that the caller has locked. A code we do not know waits: it never ends in a dial, and expires_at ends it. */
export async function refuseRequestTx(tx: TenantTransaction, accountId: string, requestId: string, code: string): Promise<void> {
  const seconds = known(code) ? AFTER_REFUSAL[code] : LONG_WAIT;
  await moveRequest(tx, accountId, requestId, seconds === null ? { state: code === 'talked' ? 'done' : 'cancelled' } : { state: 'waiting', seconds }, code);
}

/** Closes the send record of a dial whose outcome is known now, so no person is asked about it. */
export async function closeDialIntentTx(tx: TenantTransaction, accountId: string, requestId: string, callId: string, dialled: boolean): Promise<void> {
  await tx.$executeRaw`UPDATE outbound_intents SET status = ${dialled ? 'accepted' : 'failed'}, last_error = ${dialled ? 'Proved by the call' : REFUSED_BEFORE_SENDING}, updated_at = now()
    WHERE id IN (SELECT id FROM outbound_intents WHERE account_id = ${accountId}::uuid AND idempotency_key = ${`${accountId}:${dialKey(requestId, callId)}`}
      AND status IN ('dispatching', 'unknown') FOR UPDATE SKIP LOCKED)`;
}

/**
 * In every transaction that ends or confirms a call (callEndedTx), with the call's row locked. Only a request that still waits for this call changes,
 * so a late or repeated end does nothing. In a savepoint: no fault here may stop a call from ending, and clearLostDials() does it again.
 */
export async function settleDialTx(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  // Without a lock: a call coming in has no request, and that is nearly every call.
  const [seen] = await tx.$queryRaw<{ open: boolean; lost: boolean }[]>`SELECT EXISTS (SELECT 1 FROM voice_call_requests r
      WHERE r.account_id = c.account_id AND r.call_id = c.id AND r.state IN ('calling', 'unclear')) AS open, c.direction = 'outbound' AND c.contact_id IS NULL AS lost
    FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid`;
  if (!seen?.open && !seen?.lost) return;
  await tx.$executeRaw`SAVEPOINT voice_dial_settle`;
  try {
    await (seen.open ? settle : settleLost)(tx, accountId, callId);
    await tx.$executeRaw`RELEASE SAVEPOINT voice_dial_settle`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_dial_settle`;
    console.error('[voice] a dial was not settled', { error: errorName(error) });
  }
}

/**
 * The contact was deleted, and its request with it. The call is still looked up, and what it proves closes the send record: else its number would wait for a
 * person (outbound-dial.ts).
 */
async function settleLost(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  const [call] = await tx.$queryRaw<{ confirmed: boolean; dialled: boolean; proven: boolean }[]>`SELECT c.provider_confirmed_at IS NOT NULL AS confirmed, ${DIALLED} AS dialled,
      (${REACHED} OR c.provider_confirmed_at IS NOT NULL OR COALESCE(c.end_reason, '') IN ('busy', 'not_answered', 'voicemail', 'dial_refused', 'dial_failed')) AS proven
    FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL`;
  if (!call) return;
  if (call.dialled && !call.confirmed) await queueDialLookup(tx, accountId, callId, 1);
  if (call.dialled && !call.proven) return;
  const [record] = await tx.$queryRaw<{ request_id: string }[]>`SELECT ${dialKeyId(3)}::text AS request_id FROM outbound_intents i
    WHERE i.account_id = ${accountId}::uuid AND starts_with(i.idempotency_key, ${`${accountId}:voice-dial:`}) AND ${dialKeyId(4)} = ${callId}::uuid
      AND NOT EXISTS (SELECT 1 FROM voice_call_requests r WHERE r.account_id = i.account_id AND r.id = ${dialKeyId(3)})`;
  if (record?.request_id) await closeDialIntentTx(tx, accountId, record.request_id, callId, call.dialled);
}

async function settle(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  const [request] = await tx.$queryRaw<{ id: string; attempts: number; start_failures: number }[]>`SELECT id::text, attempts::int, start_failures::int
    FROM voice_call_requests WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND state IN ('calling', 'unclear') FOR UPDATE`;
  const [call] = await tx.$queryRaw<{ reason: string | null; confirmed: boolean; reached: boolean; dialled: boolean }[]>`SELECT c.end_reason AS reason,
      c.provider_confirmed_at IS NOT NULL AS confirmed, ${REACHED} AS reached, ${DIALLED} AS dialled
    FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL`;
  if (!request || !call) return;
  const { reason, dialled } = call;
  const failedStart = (seconds: number, dials = 0) => request.start_failures + 1 >= MAX_START_FAILURES
    ? moveRequest(tx, accountId, request.id, { state: 'cancelled' }, 'could_not_start', dials, 1)
    : moveRequest(tx, accountId, request.id, { state: 'waiting', seconds }, reason, dials, 1);

  // THE ONE PLACE to queue a look at the phone company's record: every dial it has not confirmed, whatever our own service says about its end.
  if (dialled && !call.confirmed) await queueDialLookup(tx, accountId, callId, 1);

  // Also when the talk broke off: whoever was reached is not phoned again by itself.
  if (call.reached) await moveRequest(tx, accountId, request.id, { state: 'done' }, 'talked');
  // Proof that nobody was phoned: the event is written before the request goes out, and only while the call is 'dialing'.
  else if (!dialled) {
    // Swept as 'unknown' (an older sweep), it would hold its money for hours, as a call that may have talked.
    await tx.$executeRaw`UPDATE voice_calls SET status = 'failed' WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND status = 'unknown'`;
    await (known(reason) ? refuseRequestTx(tx, accountId, request.id, reason) : failedStart(2 * MINUTE));
  }
  // LiveKit said no before it dialled, or the trunk failed before the phone rang (the voice service's rule).
  else if (reason === 'dial_refused' || reason === 'dial_failed') await failedStart(10 * MINUTE, -1);
  else if (reason === 'busy' || reason === 'not_answered' || reason === 'voicemail' || call.confirmed) {
    const seconds = DIAL_LADDER_SECONDS[Math.max(request.attempts, 1) - 1];
    await moveRequest(tx, accountId, request.id, seconds === undefined ? { state: 'done' } : { state: 'waiting', seconds }, seconds === undefined ? 'not_reached' : reason);
  } else {
    // The phone was dialled, and nothing proves yet how it ended.
    await tx.$executeRaw`UPDATE voice_call_requests SET state = 'unclear', code = ${reason}::text
      WHERE account_id = ${accountId}::uuid AND id = ${request.id}::uuid AND state = 'calling'`;
    return;
  }
  await closeDialIntentTx(tx, accountId, request.id, callId, dialled);
}

/** An unclear request that nothing can settle any more, and that no person is asked about. Hours, so that every look at the phone company's record is over. */
const DEAD = Prisma.sql`r.state = 'unclear'
  AND ((r.call_id IS NULL AND r.updated_at < now() - interval '1 hour')
    OR EXISTS (SELECT 1 FROM voice_calls c WHERE c.account_id = r.account_id AND c.id = r.call_id AND c.ended_at < now() - interval '3 hours'))
  AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id = r.account_id AND i.status IN ('dispatching', 'unknown')
    AND starts_with(i.idempotency_key, r.account_id::text || ':voice-dial:' || r.id::text || ':'))`;
const CLEAR_BATCH = 100;

/**
 * Hourly (retention.ts), whatever the switches say: settles a request whose call ended without it, and ends the dead ones as 'no_word', never back
 * to 'waiting'. Without it their number would be blocked for ever.
 */
export async function clearLostDials(accountId: string): Promise<void> {
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const lost = await worker((tx) => tx.$queryRaw<{ id: string; call_id: string | null }[]>`SELECT r.id::text, r.call_id::text FROM voice_call_requests r
    WHERE r.account_id = ${accountId}::uuid AND ((${DEAD}) OR (r.state = 'calling' AND EXISTS (SELECT 1 FROM voice_calls c
      WHERE c.account_id = r.account_id AND c.id = r.call_id AND c.ended_at < now() - interval '10 minutes')))
    ORDER BY r.updated_at LIMIT ${CLEAR_BATCH}`);
  for (const { id, call_id: callId } of lost) await worker(async (tx) => {
    if (callId && await lockCall(tx, callId)) await settleDialTx(tx, accountId, callId);
    await tx.$executeRaw`UPDATE voice_call_requests r SET state = 'done', code = 'no_word', phone_number = NULL, ended_at = now()
      WHERE r.account_id = ${accountId}::uuid AND r.id = ${id}::uuid AND ${DEAD}`;
  });
}
