/**
 * The clock of the AI call jobs (ca1-d, design 3.4 and 3.8): the stuck-call sweep, and the turn of the Plivo records
 * reader (src/lib/voice/telephony/plivo-records.ts).
 *
 * The sweep closes calls no word came for as 'unknown', never 'missed', and frees their live-call slot. The times are
 * ca1-a's (state.ts and crm_accounts_for_voice_sweep()). The token stays valid, so a late `finish` or Plivo's record can
 * still settle the call. It never touches a LiveKit room. Every channel is swept, browser tests included.
 *
 * Unlike the WhatsApp call sweep, neither job asks for the voice switch: turning voice off must not leave calls open for
 * ever. Payloads are empty. Idempotent: a second run finds nothing to change.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueJob, enqueueTenantJobs } from '@/lib/jobs/queue';
import { applyVoiceEvent } from './apply-event';
import { releaseCallSlot, type LockedCall } from './call-tokens';
import { DIALLED } from './outbound-settle';
import { VOICE_DIAL_TIMEOUT_SECONDS, VOICE_END_GRACE_SECONDS, VOICE_RING_TIMEOUT_SECONDS } from './state';

export const VOICE_SWEEP_JOB = 'voice.calls_sweep';
export const PROVIDER_RECORDS_JOB = 'voice.provider_records';
const SWEEP_INTERVAL_MS = 60_000;
const RECORDS_INTERVAL_MS = 120_000;
const SWEEP_BATCH = 200;
/** The next slot takes over from a run that failed. */
const MAX_ATTEMPTS = 2;

// The last slot queued by this process. Several workers meet at the dedupe key.
let lastSweepSlot = -1;
let lastRecordsSlot = -1;

/** One sweep job per workspace with a stuck call, at most once a minute. Returns how many workspaces had one. */
export async function scheduleVoiceSweeps(now: number = Date.now()): Promise<number> {
  const slot = Math.floor(now / SWEEP_INTERVAL_MS);
  if (slot === lastSweepSlot) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_accounts_for_voice_sweep()`;
  await enqueueTenantJobs(VOICE_SWEEP_JOB, {},
    accounts.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `voice-sweep:${account_id}:${slot}` })), MAX_ATTEMPTS);
  lastSweepSlot = slot;
  return accounts.length;
}

/** One job for the whole platform every two minutes, while this worker has Plivo's credentials. Returns 0 or 1. */
export async function scheduleProviderRecords(now: number = Date.now()): Promise<number> {
  // Loaded here, so that trouble in the reader can never stop the sweep above.
  if (!(await import('./telephony/plivo-records')).plivoCredentials()) return 0;
  const slot = Math.floor(now / RECORDS_INTERVAL_MS);
  if (slot === lastRecordsSlot) return 0;
  await enqueueJob(PROVIDER_RECORDS_JOB, {}, { dedupeKey: `voice-records:${slot}`, maxAttempts: MAX_ATTEMPTS });
  lastRecordsSlot = slot;
  return 1;
}

/** Test hook: forget what was queued last. */
export function resetVoiceSchedulesForTests(): void {
  lastSweepSlot = -1;
  lastRecordsSlot = -1;
}

/** The voice.calls_sweep job of one workspace. Returns how many calls it closed. */
export async function runVoiceCallsSweep(accountId: string, now: Date = new Date()): Promise<number> {
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // Locked before anything is decided: a `finish` that holds a call right now is left alone, a later one waits for us.
    // The columns are those of lockCall() (call-tokens.ts).
    const calls = await tx.$queryRaw<LockedCall[]>`SELECT id::text, account_id::text, channel, direction, purpose, status, line_id::text, agent_id::text,
        contact_id::text, livekit_call_id, max_call_seconds, started_at, answered_at, ended_at, last_event_at, duration_seconds, ended_by, end_reason, created_at
      FROM voice_calls c
      WHERE account_id = ${accountId}::uuid
        AND ((status = 'ringing' AND started_at < ${ago(VOICE_RING_TIMEOUT_SECONDS)}::timestamptz)
          OR (status = 'dialing' AND started_at < ${ago(VOICE_DIAL_TIMEOUT_SECONDS)}::timestamptz)
          OR (status = 'in_progress'
            AND COALESCE(answered_at, started_at) < ${ago(VOICE_END_GRACE_SECONDS)}::timestamptz - make_interval(secs => max_call_seconds)))
      ORDER BY started_at
      LIMIT ${SWEEP_BATCH}
      FOR UPDATE SKIP LOCKED`;
    // The minute is in the key because a swept call can be reopened by a late answer, and swept again.
    const key = `sweep:timeout:${Math.floor(now.getTime() / 60_000)}`;
    let closed = 0;
    for (const call of calls) {
      // ca3-c: a call that never dialled has failed, that is no question. Written at once: a second write of the row in this transaction (outbound-settle.ts)
      // would make PostgreSQL lock the contact after the call, and an erasure locks them the other way round.
      // Asked now that the call is locked: the statement above can have locked a call whose dial was stored after that statement began.
      const [dial] = call.channel === 'pstn' && call.direction === 'outbound' && call.status === 'dialing'
        ? await tx.$queryRaw<{ sent: boolean }[]>`SELECT ${DIALLED} AS sent FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${call.id}::uuid` : [];
      const { transition } = await applyVoiceEvent(tx, call, dial?.sent === false ? { type: 'failed', at: now, code: 'no_word' } : { type: 'sweep_timeout', at: now },
        { key, source: 'sweep', kind: 'sweep_timeout', now });
      if (!transition) continue;
      await releaseCallSlot(tx, call.id);
      closed += 1;
    }
    return closed;
  }, getWorkerPrisma());
}
