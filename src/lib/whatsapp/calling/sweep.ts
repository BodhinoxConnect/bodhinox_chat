/**
 * Ringing sweep (v2.0-a): a call still 'ringing' 90 seconds after it started (its terminate webhook lost or
 * late) is closed as missed, with the same missed-call alert as the webhook path; a call still 'accepted' 4 hours
 * after it was answered is closed as 'unknown' without an alert, so no SDP outlives its call. v2.0-b: a ringing call
 * whose accept was sent to Meta with an unclear result (sdp_answer set) is never closed as missed; it is treated like
 * an accepted call and closed as 'unknown' after 4 hours unless its terminate webhook settles it first. v2.0-c: an
 * outbound call still dialing after 3 minutes is closed as 'unknown' without an alert and never redialled. Scheduled at most once a
 * minute, one deduped job per workspace with such a call; does nothing at all while the switch is off.
 * Payloads are empty (ids and enums rule). Idempotent: a second run finds nothing to change.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { applyCallPatch } from './call-webhook';
import { callingEnabled } from './flag';
import { notifyCall } from './notify-call';
import { ACCEPTED_CAP_SECONDS, DIAL_TIMEOUT_SECONDS, nextCallState, RING_TIMEOUT_SECONDS, type CallStatus } from './state';

export const CALLS_SWEEP_JOB = 'whatsapp.calls_sweep';
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH = 200;
let lastSchedule = Number.NEGATIVE_INFINITY;

export async function scheduleCallSweeps(now: number = Date.now(), force = false): Promise<number> {
  if (!callingEnabled()) return 0;
  if (!force && now - lastSchedule < SWEEP_INTERVAL_MS) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_for_call_sweep()`;
  const slot = Math.floor(now / SWEEP_INTERVAL_MS);
  await enqueueTenantJobs(CALLS_SWEEP_JOB, {},
    accounts.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `calls-sweep:${account_id}:${slot}` })), 2);
  lastSchedule = now;
  return accounts.length;
}

/** Test hook: forget when the scheduler last ran. */
export function resetCallSweepScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

export async function runCallsSweep(accountId: string, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RING_TIMEOUT_SECONDS * 1000);
  const acceptedCutoff = new Date(now.getTime() - ACCEPTED_CAP_SECONDS * 1000);
  const dialCutoff = new Date(now.getTime() - DIAL_TIMEOUT_SECONDS * 1000);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{
      id: string; direction: 'inbound' | 'outbound'; status: string; accepted_at: Date | null; last_event_at: Date; started_at: Date; accept_dispatched: boolean;
      whatsapp_config_id: string; contact_id: string | null; conversation_id: string | null;
    }[]>(Prisma.sql`
      SELECT id::text AS id, direction, status, accepted_at, last_event_at, started_at, (sdp_answer IS NOT NULL) AS accept_dispatched,
        whatsapp_config_id::text AS whatsapp_config_id,
        contact_id::text AS contact_id, conversation_id::text AS conversation_id
      FROM whatsapp_calls
      WHERE account_id = ${accountId}::uuid
        AND ((status = 'ringing' AND sdp_answer IS NULL AND started_at < ${cutoff})
          OR ((status = 'accepted' OR (status = 'ringing' AND sdp_answer IS NOT NULL))
            AND COALESCE(accepted_at, started_at) < ${acceptedCutoff})
          OR (status = 'dialing' AND started_at < ${dialCutoff}))
      ORDER BY started_at
      LIMIT ${SWEEP_BATCH}
      FOR UPDATE SKIP LOCKED`);
    let closed = 0;
    for (const row of rows) {
      const transition = nextCallState(
        {
          direction: row.direction, status: row.status as CallStatus, accepted_at: row.accepted_at, last_event_at: row.last_event_at,
          started_at: row.started_at, accept_dispatched: row.accept_dispatched,
        },
        { type: 'sweep_timeout', at: now });
      if (!transition) continue;
      await applyCallPatch(tx, row.id, transition.patch);
      closed++;
      if (transition.becameMissed) {
        await notifyCall(tx, { kind: 'missed', call: {
          id: row.id, accountId, whatsappConfigId: row.whatsapp_config_id, contactId: row.contact_id, conversationId: row.conversation_id,
        } });
      }
    }
    return closed;
  }, getWorkerPrisma());
}
