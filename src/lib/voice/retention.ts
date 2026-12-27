/**
 * The hourly clean-up of one workspace's AI calls (ca1-a, called by src/lib/jobs/data-retention.ts), whether the voice
 * switch is on or off. The call row and its metrics stay as history, without words, audio or an unlinked number.
 *
 * Audio: the object is always deleted before its row, so a storage failure leaves the row to try again and no file is
 * ever left without one. A row is touched only an hour after its upload address ended: until then a file can still land.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { deletePrivateObjects, ObjectsNotDeletedError, privateObjectSize } from '@/lib/storage/server';
import { VOICE_SETTINGS_DEFAULTS } from './config';
import { clearLostDials } from './outbound-settle';

/** ca3-d1: how long an entry taken off the do-not-call list is kept, as proof that the person asked to be called again. */
export const DNC_PROOF_DAYS = 365;
/** ca3-c: how long a request to phone somebody is kept after its end. */
export const DIAL_REQUEST_DAYS = 365;
const BATCH = 100;
const MAX_PASSES = 20;
/** Storage questions in a row without an answer before the rest waits for the next hour. */
const MAX_UNANSWERED = 3;

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** Returns rows removed (recordings, turns, events, summaries, captured fields, old proof of the do-not-call list, old requests to phone somebody) plus caller numbers cleared. */
export async function sweepVoiceData(accountId: string): Promise<number> {
  const days = await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ retention_days: number }[]>`SELECT retention_days FROM voice_settings WHERE account_id = ${accountId}::uuid`;
    return row?.retention_days ?? VOICE_SETTINGS_DEFAULTS.retention_days;
  });
  // Words first: storage being down must never keep them longer.
  const words = await deleteOldWords(accountId, days) + await deleteOldDncProof(accountId) + await deleteOldDialRequests(accountId);
  // ca3-c: numbers that a lost call would keep taken. Before the audio, which fails when storage does.
  await clearLostDials(accountId);
  // Before the delete: a complete file whose last `finish` was lost is a good recording, not a leftover.
  await settlePending(accountId);
  return words + await deleteAudio(accountId, days);
}

/** Turns, events, summaries, captured fields, action runs and an unknown caller's tasks of calls past `days`, and the number of a caller who is no contact. */
async function deleteOldWords(accountId: string, days: number): Promise<number> {
  let removed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const batch = await worker(accountId, async (tx) => {
      // The call row is locked first, as everywhere: a late turn waits, and an erasure of the same call cannot deadlock.
      const calls = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM voice_calls c
        WHERE c.account_id = ${accountId}::uuid AND c.started_at < now() - make_interval(days => ${days}::int)
          AND (c.remote_phone IS NOT NULL
            OR EXISTS (SELECT 1 FROM voice_call_turns t WHERE t.account_id = c.account_id AND t.call_id = c.id)
            OR EXISTS (SELECT 1 FROM voice_call_events e WHERE e.account_id = c.account_id AND e.call_id = c.id)
            OR EXISTS (SELECT 1 FROM voice_call_summaries s WHERE s.account_id = c.account_id AND s.call_id = c.id)
            OR EXISTS (SELECT 1 FROM voice_captured_fields f WHERE f.account_id = c.account_id AND f.call_id = c.id)
            OR EXISTS (SELECT 1 FROM voice_action_runs r WHERE r.account_id = c.account_id AND r.call_id = c.id)
            OR EXISTS (SELECT 1 FROM tasks k WHERE k.account_id = c.account_id AND k.voice_call_id = c.id AND k.contact_id IS NULL))
        ORDER BY c.started_at LIMIT ${BATCH} FOR UPDATE OF c SKIP LOCKED`;
      if (!calls.length) return { calls: 0, rows: 0 };
      const ids = calls.map((call) => call.id);
      const turns = await tx.$executeRaw`DELETE FROM voice_call_turns WHERE account_id = ${accountId}::uuid AND call_id = ANY(${ids}::uuid[])`;
      const events = await tx.$executeRaw`DELETE FROM voice_call_events WHERE account_id = ${accountId}::uuid AND call_id = ANY(${ids}::uuid[])`;
      const numbers = await tx.$executeRaw`UPDATE voice_calls SET remote_phone = NULL
        WHERE account_id = ${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND remote_phone IS NOT NULL`;
      // ca2-a: a summary and a quote are the caller's words too. A proposal nobody decided on goes with them.
      const summaries = await tx.$executeRaw`DELETE FROM voice_call_summaries WHERE account_id = ${accountId}::uuid AND call_id = ANY(${ids}::uuid[])`;
      const fields = await tx.$executeRaw`DELETE FROM voice_captured_fields WHERE account_id = ${accountId}::uuid AND call_id = ANY(${ids}::uuid[])`;
      const actions = await tx.$executeRaw`DELETE FROM voice_action_runs WHERE account_id = ${accountId}::uuid AND call_id = ANY(${ids}::uuid[])`;
      // An unknown caller's task holds their words, and without the number above nobody can call back or find it for an erasure.
      const tasks = await tx.$executeRaw`DELETE FROM tasks WHERE account_id = ${accountId}::uuid AND contact_id IS NULL AND voice_call_id = ANY(${ids}::uuid[])`;
      return { calls: calls.length, rows: turns + events + numbers + summaries + fields + actions + tasks };
    });
    removed += batch.rows;
    if (batch.calls < BATCH) break;
  }
  return removed;
}

/** ca3-d1: an entry that counts is never deleted (the database refuses it too). A complaint holds no words and no number, and stays. ARRAY: chosen and locked once, whatever the plan. */
const deleteOldDncProof = (accountId: string) => inBatches(accountId, (tx) => tx.$executeRaw`DELETE FROM voice_dnc_entries WHERE account_id = ${accountId}::uuid AND id = ANY(ARRAY(
  SELECT e.id FROM voice_dnc_entries e WHERE e.account_id = ${accountId}::uuid AND e.removed_at < now() - make_interval(days => ${DNC_PROOF_DAYS}::int)
  ORDER BY e.removed_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED))`);

/** ca3-c: only one that has ended has ended_at (a CHECK), so one that waits, calls or is unclear stays, however old. */
const deleteOldDialRequests = (accountId: string) => inBatches(accountId, (tx) => tx.$executeRaw`DELETE FROM voice_call_requests WHERE account_id = ${accountId}::uuid AND id = ANY(ARRAY(
  SELECT r.id FROM voice_call_requests r WHERE r.account_id = ${accountId}::uuid AND r.ended_at < now() - make_interval(days => ${DIAL_REQUEST_DAYS}::int)
  ORDER BY r.ended_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED))`);

async function inBatches(accountId: string, remove: (tx: TenantTransaction) => Promise<number>): Promise<number> {
  let removed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const rows = await worker(accountId, remove);
    removed += rows;
    if (rows < BATCH) break;
  }
  return removed;
}

/** Decides `pending` recordings from what storage holds: `ready` with exactly the declared size, otherwise `failed`. */
async function settlePending(accountId: string): Promise<void> {
  const waiting: string[] = [];
  let inARow = 0;
  for (let pass = 0; pass < MAX_PASSES && inARow < MAX_UNANSWERED; pass++) {
    const rows = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; byte_size: number | null }[]>`
      SELECT id::text AS id, byte_size::int AS byte_size FROM voice_call_recordings
      WHERE account_id = ${accountId}::uuid AND status = 'pending' AND call_id IS NOT NULL
        AND upload_expires_at < now() - interval '1 hour' AND id <> ALL(${waiting}::uuid[])
      ORDER BY upload_expires_at LIMIT ${BATCH}`);
    for (const { id, byte_size: declared } of rows) {
      let complete = false;
      if (declared !== null) {
        try {
          complete = (await privateObjectSize(voiceRecordingKey(accountId, id))) === declared;
          inARow = 0;
        } catch {
          waiting.push(id);
          if (++inARow >= MAX_UNANSWERED) break;
          continue;
        }
      }
      // No lock is held while storage answers, so the conditions are repeated: a `finish` or a new upload address wins.
      await worker(accountId, (tx) => tx.$executeRaw`UPDATE voice_call_recordings
        SET status = ${complete ? 'ready' : 'failed'}, ready_at = CASE WHEN ${complete}::boolean THEN now() END
        WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid AND status = 'pending'
          AND upload_expires_at < now() - interval '1 hour' AND byte_size IS NOT DISTINCT FROM ${declared}::bigint`);
    }
    if (rows.length < BATCH) break;
  }
  if (waiting.length) console.warn('[voice-retention] storage did not answer; recordings stay pending', { count: waiting.length });
}

/**
 * Audio without a call, failed or past `days`: the object, then the row. A file that storage refuses to delete holds back
 * no other; the step fails at the end, and the next hour tries it again.
 */
async function deleteAudio(accountId: string, days: number): Promise<number> {
  let removed = 0;
  const refused: string[] = [];
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Claimed by taking the row off its call, in the statement that checks it. From then on no `finish`, new upload
    // address or playback finds it, and a run that stops half way leaves a row that the next one deletes.
    const claimed = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`UPDATE voice_call_recordings SET call_id = NULL
      WHERE account_id = ${accountId}::uuid AND id IN (SELECT r.id FROM voice_call_recordings r
        WHERE r.account_id = ${accountId}::uuid AND r.upload_expires_at < now() - interval '1 hour' AND r.id <> ALL(${refused}::uuid[])
          AND (r.call_id IS NULL OR r.status = 'failed' OR r.created_at < now() - make_interval(days => ${days}::int))
        ORDER BY r.created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id`);
    if (!claimed.length) break;
    try {
      await deletePrivateObjects(claimed.map((row) => voiceRecordingKey(accountId, row.id)));
    } catch (error) {
      if (!(error instanceof ObjectsNotDeletedError)) throw error;
      refused.push(...claimed.filter((row) => error.keys.includes(voiceRecordingKey(accountId, row.id))).map((row) => row.id));
    }
    removed += await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM voice_call_recordings
      WHERE account_id = ${accountId}::uuid AND id = ANY(${claimed.map((row) => row.id)}::uuid[]) AND id <> ALL(${refused}::uuid[])
        AND call_id IS NULL AND upload_expires_at < now() - interval '1 hour'`);
    if (claimed.length < BATCH) break;
  }
  if (refused.length) throw new ObjectsNotDeletedError(refused.map((id) => voiceRecordingKey(accountId, id)));
  return removed;
}
