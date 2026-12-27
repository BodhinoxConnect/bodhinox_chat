/**
 * The dial of a call the AI makes (ca3-c). Server only, worker only. Two jobs:
 *
 *  voice.dial        takes a due request, makes one call row with its money held, and the room the agent gets ready in. Nobody is phoned.
 *  voice.dial_place  queued when the agent says 'ready' (ingest.ts): the last check, then one request to LiveKit, inside dispatchOnce.
 *
 * ONE CALL ROW IS AT MOST ONE DIAL. 'app:dial_sent' is written under the call's lock, only while the call is 'dialing', and committed before the
 * request goes out. So a call without it was never dialled: closing the call proves that and stops a slower worker too. A call with it may have rung,
 * and only outbound-settle.ts decides whether the person may be phoned again.
 *
 * LOCKS: outbound-settle.ts. No lock is held while LiveKit answers. Logs: a step and a code, never a number, a name or an id.
 */
import { randomUUID } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueJob } from '@/lib/jobs/queue';
import { applyVoiceEvent } from './apply-event';
import { createClaim, endCallTokens, lockCall, type LockedCall } from './call-tokens';
import { callerSpellings } from './caller-number';
import { effectiveMaxCallSeconds, voiceSettingsOrDefault, type VoiceSettings } from './config';
import { voiceDialingPaused, voiceOutboundEnabled } from './flag';
import { hasSqlState } from './inbound';
import { createDialRoom, deleteRoom, dialPhone, DialRefusedError, livekitConfig, type Dial, type LivekitConfig } from './livekit';
import { assertVoiceOutboundAllowed, voiceOutboundCheck } from './outbound-gate';
import { outboundRules, type OutboundDial, type OutboundRules } from './outbound-rules';
import { closeDialIntentTx, DIAL_SENT_KEY, DIALLED, dialKey, neverAgain, phoneMayRing, refuseRequestTx, settleDialTx } from './outbound-settle';
import { nextVoiceState } from './state';
import { holdForCall, reserveCheck } from './wallet/hold';
import { walletMinutePrice } from './wallet/price';

export const VOICE_DIAL_JOB = 'voice.dial';
const DIAL_ATTEMPTS = 5;
const SCHEDULE_INTERVAL_MS = 60_000;
/** The agent waits 30 s for the phone, counted from its 'ready'. */
export const READY_MAX_SECONDS = 15;
/** A worker that froze after the last check does not send any more. */
const SEND_WITHIN_MS = 5_000;

const inWorkspace = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
const note = (step: string, code: string) => console.warn('[voice] dial', { step, code });

// ---------------------------------------------------------------------------------------------------------------- the clock

let lastSlot = -1;

/**
 * Queues a job for each request that is due, once a minute. Asks nothing while calls out are off or paused. Every wait moves next_at, so the next try has
 * a key of its own. A request that is still due though its job is over (it died) would be hidden behind that key: it waits half an hour and gets a new one.
 */
export async function scheduleVoiceDials(now: number = Date.now()): Promise<number> {
  if (!voiceOutboundEnabled() || voiceDialingPaused()) return 0;
  const slot = Math.floor(now / SCHEDULE_INTERVAL_MS);
  if (slot === lastSlot) return 0;
  const db = getWorkerPrisma();
  const due = await db.$queryRaw<{ account_id: string; request_id: string; at: string }[]>`SELECT account_id::text, request_id::text,
    floor(extract(epoch FROM next_at) * 1000)::bigint::text AS at FROM crm_due_voice_dials(100)`;
  const keyOf = (row: { request_id: string; at: string }) => `voice-dial:${row.request_id}:${row.at}`;
  const over = new Set((await db.$queryRaw<{ dedupe_key: string }[]>`SELECT dedupe_key FROM jobs
    WHERE dedupe_key = ANY(${due.map(keyOf)}::text[]) AND status IN ('done', 'failed')`).map((job) => job.dedupe_key));
  for (const row of due) {
    if (over.has(keyOf(row))) await inWorkspace(row.account_id, (tx) => tx.$executeRaw`UPDATE voice_call_requests SET next_at = now() + interval '30 minutes', code = 'job_failed'
      WHERE account_id = ${row.account_id}::uuid AND id = ${row.request_id}::uuid AND state = 'waiting' AND floor(extract(epoch FROM next_at) * 1000)::bigint = ${row.at}::bigint`);
    else await enqueueJob(VOICE_DIAL_JOB, { requestId: row.request_id }, { tenantId: row.account_id, dedupeKey: keyOf(row), maxAttempts: DIAL_ATTEMPTS });
  }
  lastSlot = slot;
  return due.length;
}

// -------------------------------------------------------------------------------------------------------- a call not dialled

/** Under the call's lock: the phone may have rung. */
async function dialSent(tx: TenantTransaction, call: LockedCall): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ yes: boolean }[]>`SELECT ${DIALLED} AS yes FROM voice_calls c WHERE c.account_id = ${call.account_id}::uuid AND c.id = ${call.id}::uuid`;
  return row?.yes !== false;
}

/** Ends a call for which it is proven that nobody was phoned. The request follows in callEndedTx. Its room, when the call has ended. */
async function closeCall(tx: TenantTransaction, call: LockedCall, code: string): Promise<string | null> {
  if (call.status !== 'dialing') return call.ended_at ? call.livekit_call_id : null;
  await applyVoiceEvent(tx, call, { type: 'failed', at: new Date(), code }, { key: 'app:dispatch_failed', kind: 'dispatch_failed', source: 'app' });
  await endCallTokens(tx, call.id);
  return call.livekit_call_id;
}

/** closeCall, but only when the phone was not dialled. Null: it was, or the call is gone. */
const abandon = (accountId: string, callId: string, code: string) => inWorkspace(accountId, async (tx) => {
  const call = await lockCall(tx, callId);
  return call && !(await dialSent(tx, call)) ? closeCall(tx, call, code) : null;
});

/** The call is closed by now, so an agent in there can start nothing. An empty room closes by itself. */
async function dropRoom(config: LivekitConfig | null, room: string | null): Promise<void> {
  if (config && room) await deleteRoom(config, room).catch(() => note('room', 'not_closed'));
}

// ----------------------------------------------------------------------------------------------------------------- voice.dial

/**
 * Whether we talk with this person now, in or out, by phone or on WhatsApp, in another call than `callId`. A call that the sweep closed can still be talking:
 * its token then has a place.
 */
async function inAnotherCall(tx: TenantTransaction, accountId: string, contactId: string, phoneNumber: string, callId: string): Promise<boolean> {
  const spellings = callerSpellings(phoneNumber);
  const [row] = await tx.$queryRaw<{ yes: boolean }[]>`WITH person AS (SELECT id FROM contacts
      WHERE account_id = ${accountId}::uuid AND (id = ${contactId}::uuid OR phone_normalized = ANY(${spellings}::text[])))
    SELECT EXISTS (SELECT 1 FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id <> ${callId}::uuid AND c.channel <> 'web_test'
        AND (c.contact_id IN (SELECT id FROM person) OR c.remote_phone = ANY(${spellings}::text[]))
        AND (c.ended_at IS NULL OR EXISTS (SELECT 1 FROM voice_call_tokens t WHERE t.account_id = c.account_id AND t.call_id = c.id AND t.slot_until > now())))
      OR EXISTS (SELECT 1 FROM whatsapp_calls w WHERE w.account_id = ${accountId}::uuid AND w.contact_id IN (SELECT id FROM person)
        AND w.status IN ('ringing', 'accepted', 'dialing') AND w.started_at > now() - interval '4 hours') AS yes`;
  return row?.yes !== false;
}

/**
 * Whether this phone may still ring or talk from a dial whose contact, and with it the request that held the number, is gone. The send record stays, with ids only.
 *  - The contact was deleted: its number is on the call now (trigger contacts_voice_calls_keep_number). Only that number waits, and longer than 20 minutes while a
 *    person is asked about the dial. The last ten digits decide, as for the do-not-call list: the contact may have been saved anew since, in another spelling.
 *  - It was erased, or the call was deleted too: nobody can tell whom that dial was to, so every dial of the workspace waits.
 */
async function lostDialOpen(tx: TenantTransaction, accountId: string, phoneNumber: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ yes: boolean }[]>`SELECT EXISTS (SELECT 1 FROM outbound_intents i
    LEFT JOIN voice_calls c ON c.account_id = i.account_id AND c.id = left(split_part(i.idempotency_key, ':', 4), 36)::uuid
    WHERE i.account_id = ${accountId}::uuid AND i.idempotency_key LIKE ${`${accountId}:voice-dial:%`} AND i.status <> 'failed'
      AND NOT EXISTS (SELECT 1 FROM voice_call_requests r WHERE r.account_id = i.account_id AND r.id::text = split_part(i.idempotency_key, ':', 3))
      AND CASE WHEN c.remote_phone IS NULL THEN ${phoneMayRing('i')}
        ELSE right(c.remote_phone, 10) = right(${phoneNumber}, 10) AND (${phoneMayRing('i')} OR i.status <> 'accepted') END) AS yes`;
  return row?.yes !== false;
}

interface RequestRow { id: string; contact_id: string; line_id: string; channel: string; purpose: OutboundDial['purpose']; created_by: string | null; expired: boolean }
interface StartedDial { callId: string; room: string; claim: string }

/** One transaction: the call with its money and its claim, or a refusal on the request. Null: nothing to start. */
async function startDial(tx: TenantTransaction, accountId: string, requestId: string, config: LivekitConfig | null, rules: OutboundRules): Promise<StartedDial | null> {
  const contactOf = await tx.$queryRaw<{ id: string }[]>`SELECT contact_id::text AS id FROM voice_call_requests
    WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid AND state = 'waiting' AND next_at <= now()`;
  if (!contactOf.length) return null;
  await tx.$queryRaw`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
  await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id = ${accountId}::uuid AND id = ${contactOf[0].id}::uuid FOR KEY SHARE`;
  const [request] = await tx.$queryRaw<RequestRow[]>`SELECT id::text, contact_id::text, line_id::text, channel, purpose, created_by::text, expires_at <= now() AS expired
    FROM voice_call_requests WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid AND state = 'waiting' AND next_at <= now() FOR UPDATE`;
  if (!request) return null;
  // Merged meanwhile: the contact it has now is not locked. The job runs again.
  if (request.contact_id !== contactOf[0].id) throw new Error('voice dial contact moved');
  const refuse = async (code: string) => { await refuseRequestTx(tx, accountId, requestId, code); note('start', code); return null; };

  if (request.expired) return refuse('expired');
  const never = await neverAgain(tx, accountId, requestId);
  if (never) return refuse(never);
  const target = await voiceOutboundCheck(tx, { accountId, contactId: request.contact_id, lineId: request.line_id, channel: request.channel, purpose: request.purpose }, rules);
  if (typeof target === 'string') return refuse(target);
  if (!config) return refuse('not_configured');

  // From here a refusal takes the new call back. Two requests for one number meet at the unique key: the second waits for the first, and loses.
  await tx.$executeRaw`SAVEPOINT voice_dial`;
  const started = await newCall(tx, accountId, request, target).catch((error: unknown) => {
    if (hasSqlState(error, '23505')) return 'contact_busy';
    throw error;
  });
  if (typeof started !== 'string') return started;
  await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_dial`;
  return refuse(started);
}

async function newCall(tx: TenantTransaction, accountId: string, request: RequestRow, target: { phoneNumber: string; agentId: string }): Promise<StartedDial | string> {
  // The gate proved that the profile exists and is on.
  const [profile] = await tx.$queryRaw<{ language: string; max_call_seconds: number | null }[]>`SELECT language, max_call_seconds FROM voice_agent_profiles
    WHERE account_id = ${accountId}::uuid AND agent_id = ${target.agentId}::uuid`;
  if (!profile) return 'no_agent';
  const [settings] = await tx.$queryRaw<VoiceSettings[]>`SELECT enabled, recording_mode, retention_days, default_max_call_seconds FROM voice_settings WHERE account_id = ${accountId}::uuid`;
  const maxSeconds = effectiveMaxCallSeconds(profile.max_call_seconds, voiceSettingsOrDefault(settings).default_max_call_seconds);
  const now = new Date(), first = nextVoiceState(null, { type: 'dial_started', at: now }, now);
  if (!first) throw new Error('voice state refused a new call');
  const room = `out_${randomUUID()}`;
  const [call] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO voice_calls(account_id, channel, direction, purpose, status, line_id, agent_id, contact_id, livekit_call_id, language,
      max_call_seconds, started_at, last_event_at, started_by)
    VALUES(${accountId}::uuid, 'pstn', 'outbound', ${request.purpose}, ${first.patch.status}, ${request.line_id}::uuid, ${target.agentId}::uuid, ${request.contact_id}::uuid, ${room},
      ${profile.language}, ${maxSeconds}::int, ${first.patch.started_at}::timestamptz, ${first.patch.last_event_at}::timestamptz, ${request.created_by}::uuid)
    RETURNING id::text`;
  await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    VALUES(${accountId}::uuid, ${call.id}::uuid, 'app:dial_started', 'dial_started', 'app', true, ${now}::timestamptz)`;
  // Before the wallet: this waits for whoever holds the number now, and calls coming in need the wallet.
  await tx.$executeRaw`UPDATE voice_call_requests SET state = 'calling', call_id = ${call.id}::uuid, phone_number = ${target.phoneNumber}, code = NULL
    WHERE account_id = ${accountId}::uuid AND id = ${request.id}::uuid`;
  // After it: a delete or an erasure that ran until now held the number.
  if (await inAnotherCall(tx, accountId, request.contact_id, target.phoneNumber, call.id) || await lostDialOpen(tx, accountId, target.phoneNumber)) return 'contact_busy';
  const hold = await reserveCheck(tx, accountId, maxSeconds);
  // A call that comes in is free while calls have no price. One that we make never is.
  if (hold === null) return 'no_price';
  if (typeof hold === 'string') return hold;
  await holdForCall(tx, accountId, call.id, hold);
  const { claim } = await createClaim(tx, { callId: call.id, agentId: target.agentId });
  return { callId: call.id, room, claim };
}

/**
 * The voice.dial job. `again`: an earlier run of the same job stopped half way. Its call may have a room or none, so that call is closed, unless the phone was
 * dialled, and the request waits for its next try.
 */
export async function runVoiceDial(accountId: string, requestId: string, again = false, rules: OutboundRules = outboundRules): Promise<void> {
  const config = livekitConfig();
  if (again) {
    const [last] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ call_id: string | null }[]>`SELECT call_id::text FROM voice_call_requests
      WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid`);
    if (last?.call_id) await dropRoom(config, await abandon(accountId, last.call_id, 'dispatch_failed'));
  }
  const started = await inWorkspace(accountId, (tx) => startDial(tx, accountId, requestId, config, rules));
  if (!started) return;
  try {
    await createDialRoom(config!, { room: started.room, claim: started.claim });
  } catch {
    // Never a second room for this call. The first request may have worked, and the phone may even be dialled by now: abandon() looks.
    note('room', 'not_made');
    await dropRoom(config, await abandon(accountId, started.callId, 'dispatch_failed'));
  }
}

// ----------------------------------------------------------------------------------------------------------- voice.dial_place

/** The last moment before the phone rings: everything is read anew under the locks of the call and its request. Every "no" is thrown as "nothing was sent". */
async function lastCheck(tx: TenantTransaction, accountId: string, requestId: string, callId: string, config: LivekitConfig | null, rules: OutboundRules): Promise<Dial> {
  const no = (code: string) => new NotDispatchedError(code);
  const call = await lockCall(tx, callId);
  if (call?.status !== 'dialing' || call.direction !== 'outbound') throw no('call_closed');
  const [request] = await tx.$queryRaw<(Omit<RequestRow, 'created_by' | 'expired'> & { phone_number: string })[]>`SELECT id::text, contact_id::text, line_id::text, channel, purpose, phone_number
    FROM voice_call_requests WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid AND call_id = ${callId}::uuid AND state = 'calling' FOR UPDATE`;
  if (!request) throw no('request_gone');
  const target = await assertVoiceOutboundAllowed(tx,
    { accountId, contactId: request.contact_id, lineId: request.line_id, channel: request.channel, purpose: request.purpose }, rules);
  if (target.phoneNumber !== request.phone_number) throw no('number_changed');
  // The agent that waits in the room is not the line's any more: the gate asked about another one.
  if (target.agentId !== call.agent_id) throw no('agent_changed');
  const never = await neverAgain(tx, accountId, requestId);
  if (never) throw no(never);
  // They may have phoned us since the start.
  if (await inAnotherCall(tx, accountId, request.contact_id, target.phoneNumber, callId)) throw no('contact_busy');
  const [money] = await tx.$queryRaw<{ held: boolean }[]>`SELECT EXISTS (SELECT 1 FROM voice_wallet_holds
    WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND state = 'open') AS held`;
  if (money?.held !== true || await walletMinutePrice(tx) === null) throw no('no_price');
  if (!config) throw no('not_configured');
  // By our own clock, and by the first one: the service's clock may be wrong, and a repeat does not make the agent wait longer.
  const [ready] = await tx.$queryRaw<{ fresh: boolean | null }[]>`SELECT clock_timestamp() - min(created_at) <= make_interval(secs => ${READY_MAX_SECONDS}::int) AS fresh
    FROM voice_call_events WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND kind = 'ready' AND source = 'service'`;
  if (ready?.fresh !== true) throw no('too_late');
  // No ON CONFLICT: a second dial of one call fails here, and not as "nothing was sent".
  await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    VALUES(${accountId}::uuid, ${callId}::uuid, ${DIAL_SENT_KEY}, 'dial_sent', 'app', false, clock_timestamp())`;
  await tx.$executeRaw`UPDATE voice_call_requests SET attempts = attempts + 1 WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid`;
  return { callId, room: call.livekit_call_id, trunkId: target.trunkId, to: target.phoneNumber, from: target.lineNumber, maxCallSeconds: call.max_call_seconds };
}

/**
 * After a dial that did not simply work, also one of a run before this. Proof that nobody was phoned: no 'app:dial_sent', or the refusal of the request that
 * this very run sent. A 'failed' send record is none: another run or a person may have written it. The call is closed then, and its room is returned. Else
 * the phone may be ringing: call and room are left alone, and the request is unclear.
 */
const afterFailure = (accountId: string, requestId: string, callId: string, code: string | null) => inWorkspace(accountId, async (tx) => {
  const call = await lockCall(tx, callId);
  if (!call) return null;
  const sent = await dialSent(tx, call);
  if (!sent || code === 'dial_refused') {
    // The call ended before the refusal came, so its end did not know that nobody was phoned.
    if (sent && call.ended_at) {
      await tx.$executeRaw`UPDATE voice_calls SET status = 'failed', end_reason = 'dial_refused' WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND answered_at IS NULL
        AND EXISTS (SELECT 1 FROM voice_call_requests r WHERE r.account_id = ${accountId}::uuid AND r.call_id = ${callId}::uuid AND r.state = 'unclear')`;
      await settleDialTx(tx, accountId, callId);
    }
    const room = await closeCall(tx, call, code ?? 'dispatch_failed');
    if (!sent) await closeDialIntentTx(tx, accountId, requestId, callId, false);
    return room;
  }
  if (call.ended_at) await settleDialTx(tx, accountId, callId);
  else await tx.$executeRaw`UPDATE voice_call_requests SET state = 'unclear', code = 'dial_unclear'
    WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid AND call_id = ${callId}::uuid AND state = 'calling'`;
  // The call ended while LiveKit was asked, and its request was settled by that: dispatchOnce wrote "unclear" over it since.
  const settled = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_call_requests
    WHERE account_id = ${accountId}::uuid AND id = ${requestId}::uuid AND call_id = ${callId}::uuid AND state NOT IN ('calling', 'unclear')`;
  if (settled.length) await closeDialIntentTx(tx, accountId, requestId, callId, true);
  return null;
});

/** The voice.dial_place job. Run again it never dials again: dispatchOnce keeps the key of this call. */
export async function runVoiceDialPlace(accountId: string, callId: string, rules: OutboundRules = outboundRules): Promise<void> {
  const config = livekitConfig();
  const [request] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_call_requests
    WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid`);
  // The contact was deleted, and the wish to phone with it.
  if (!request) return dropRoom(config, await abandon(accountId, callId, 'request_gone'));
  try {
    await dispatchOnce(accountId, dialKey(request.id, callId), async () => {
      let checkedAt = 0;
      const dial = await inWorkspace(accountId, async (tx) => {
        const checked = await lastCheck(tx, accountId, request.id, callId, config, rules);
        checkedAt = Date.now();
        return checked;
      });
      if (Date.now() - checkedAt > SEND_WITHIN_MS) throw new DialRefusedError('too_late');
      return dialPhone(config, dial);
    });
  } catch (error) {
    const refused = error instanceof NotDispatchedError;
    if (!refused && !(error instanceof UncertainDispatchError)) throw error;
    note('place', error instanceof DialRefusedError ? `dial_refused_${error.reason}` : refused ? error.message : 'unclear');
    await dropRoom(config, await afterFailure(accountId, request.id, callId, refused ? error.message : null));
  }
}
