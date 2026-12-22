/**
 * Call recordings (v2.0-e), server only. The browser of the member on the call mixes both sides and
 * uploads them in 5-second chunks; a job joins the chunks into one private object; playback streams through the app.
 * That member is answered_by: who answered an incoming call, or who placed an outgoing one (v2.0-c).
 *
 * Roles: whatsapp_call_recordings is written only by the worker role (the app role can only read it), settings by
 * the app role of an admin. Every query runs in withTenant with account_id pinned. The routes have already checked
 * the switch, session, role, CSRF, permission and rate limit; here the member must also be the one on that live call
 * (upload) or see the call's conversation (playback, delete).
 *
 * The audio is customer content: it lives only under the workspace's private storage prefix, under keys built from
 * ids (src/lib/storage/policy.ts), with no signed URL. Logs, job payloads and audit rows carry ids, counts and
 * outcome words only. Objects are always deleted before their row, so a storage failure leaves the row to try again.
 *
 * The optional notice is one WhatsApp text through an outbound intent: an unclear send is never repeated
 * automatically (it waits in the needs-review list like any other).
 */
import { Prisma } from '@prisma/client';

import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueJob } from '@/lib/jobs/queue';
import { callRecordingChunkKey, callRecordingKey } from '@/lib/storage/policy';
import {
  deletePrivateObjects, getPrivateObject, isMissingObject, putPrivateObjectOnce, storageConfigured,
} from '@/lib/storage/server';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import type { Member } from './call-actions';
import { callVisibleSql } from './call-list';
import { callRecordingEnabled } from './recording-flag';
import { enqueueForReadyRecording } from './transcripts';
import {
  DEFAULT_RETENTION_DAYS, FAILED_AFTER_HOURS, MAX_CHUNKS, MAX_RECORDING_BYTES, MAX_RETENTION_DAYS, MIN_RETENTION_DAYS,
  NOTICE_TEXT_MAX, PLAY_AUDIT_MINUTES, RECORDING_BITRATE, RECORDING_CHUNK_MS, RECORDING_MODES, RECORDING_SWEEP_BATCH,
  STALE_PROCESSING_MINUTES, STALE_RECORDING_HOURS, STALE_RECORDING_MINUTES, UPLOAD_GRACE_SECONDS, type RecordingMode,
} from './recording-limits';

export const FINALIZE_JOB = 'whatsapp.call_recording_finalize';
export const NOTICE_JOB = 'whatsapp.call_recording_notice';

export type RecordingErrorCode =
  | 'not_found' | 'invalid' | 'consent_required' | 'notice_text_required' | 'storage_unavailable' | 'out_of_order' | 'too_large';

/** A refused recording request. `next` is the chunk the server expects (out_of_order only). */
export class RecordingError extends Error {
  constructor(readonly code: RecordingErrorCode, readonly status: number, readonly next?: number) {
    super(code);
    this.name = 'RecordingError';
  }
}
const notFound = () => new RecordingError('not_found', 404);

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

const audit = (tx: TenantTransaction, accountId: string, userId: string, action: string, resourceId: string | null,
  metadata: Record<string, unknown> = {}) => tx.$executeRaw`
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
  VALUES(${accountId}::uuid, ${userId}::uuid, ${action}, ${resourceId}, ${JSON.stringify(metadata)}::jsonb)`;

// ---- settings ------------------------------------------------------------------------------------------------

export interface RecordingSettings {
  mode: RecordingMode;
  retention_days: number;
  consent_confirmed_at: string | null;
  notice_enabled: boolean;
  notice_text: string | null;
  /** v2.0-e2: recorded calls are written out. */
  transcripts_enabled: boolean;
}

export interface RecordingSettingsInput {
  mode: RecordingMode;
  retention_days: number;
  /** The admin ticked "customers are told" in this request. */
  consent_confirmed: boolean;
  notice_enabled: boolean;
  notice_text: string | null;
  /** Left out: the stored value stays. */
  transcripts_enabled?: boolean;
}

interface SettingsRow {
  mode: RecordingMode; retention_days: number; consent_confirmed_at: Date | null; notice_enabled: boolean; notice_text: string | null;
  transcripts_enabled: boolean;
}

async function readSettings(tx: TenantTransaction, accountId: string): Promise<RecordingSettings> {
  const [row] = await tx.$queryRaw<SettingsRow[]>`SELECT mode, retention_days, consent_confirmed_at, notice_enabled, notice_text, transcripts_enabled
    FROM whatsapp_call_recording_settings WHERE account_id = ${accountId}::uuid`;
  return row ? { ...row, consent_confirmed_at: row.consent_confirmed_at?.toISOString() ?? null }
    : { mode: 'off', retention_days: DEFAULT_RETENTION_DAYS, consent_confirmed_at: null, notice_enabled: false, notice_text: null,
      transcripts_enabled: false };
}

export const getRecordingSettings = (ctx: TenantContext): Promise<RecordingSettings> =>
  withTenant(ctx, (tx) => readSettings(tx, ctx.accountId));

export async function saveRecordingSettings(ctx: TenantContext & { userId: string }, input: RecordingSettingsInput): Promise<RecordingSettings> {
  const { mode, retention_days: days, consent_confirmed: confirmed, notice_enabled: notice } = input;
  const text = input.notice_text?.trim() || null;
  if (!RECORDING_MODES.includes(mode) || !Number.isInteger(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS
    || (text !== null && text.length > NOTICE_TEXT_MAX)) throw new RecordingError('invalid', 400);
  if (notice && !text) throw new RecordingError('notice_text_required', 400);
  return withTenant(ctx, async (tx) => {
    const stored = await readSettings(tx, ctx.accountId);
    if (mode !== 'off' && !confirmed && !stored.consent_confirmed_at) throw new RecordingError('consent_required', 400);
    const transcripts = input.transcripts_enabled ?? stored.transcripts_enabled;
    await tx.$executeRaw`INSERT INTO whatsapp_call_recording_settings AS s
        (account_id, mode, retention_days, consent_confirmed_at, consent_confirmed_by, notice_enabled, notice_text, transcripts_enabled, updated_by)
      VALUES(${ctx.accountId}::uuid, ${mode}, ${days}::int,
        COALESCE(CASE WHEN ${confirmed}::boolean THEN now() END, ${stored.consent_confirmed_at}::timestamptz),
        CASE WHEN ${confirmed}::boolean THEN ${ctx.userId}::uuid END, ${notice}, ${text}, ${transcripts}::boolean, ${ctx.userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET mode = EXCLUDED.mode, retention_days = EXCLUDED.retention_days,
        consent_confirmed_at = CASE WHEN ${confirmed}::boolean THEN EXCLUDED.consent_confirmed_at ELSE s.consent_confirmed_at END,
        consent_confirmed_by = COALESCE(EXCLUDED.consent_confirmed_by, s.consent_confirmed_by),
        notice_enabled = EXCLUDED.notice_enabled, notice_text = EXCLUDED.notice_text,
        transcripts_enabled = EXCLUDED.transcripts_enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(tx, ctx.accountId, ctx.userId, 'calls.recording.settings_updated', null,
      { mode, retention_days: days, notice_enabled: notice, consent_confirmed: confirmed, transcripts_enabled: transcripts });
    return readSettings(tx, ctx.accountId);
  });
}

// ---- recording: start, chunks, complete (the member on the call) -----------------------------------------------

type NotStarted = 'off' | 'ask' | 'exists';
export type StartResult =
  | { recording: true; recording_id: string; chunk_ms: number; bitrate: number }
  | { recording: false; reason: NotStarted };

/** Starts the recording of a call this member answered or placed and is on now, when the workspace records calls. One recording per call. */
export async function startRecording(member: Member, callId: string,
  input: { mimeType: 'audio/webm' | 'audio/mp4'; manual: boolean }): Promise<StartResult> {
  const { accountId, userId } = member;
  const started = await worker(accountId, async (tx): Promise<{ id: string; notice: boolean } | { reason: NotStarted }> => {
    const [call] = await tx.$queryRaw<{ mode: RecordingMode | null; notice: boolean }[]>`
      SELECT s.mode, (COALESCE(s.notice_enabled, false) AND s.notice_text IS NOT NULL AND c.conversation_id IS NOT NULL) AS notice
      FROM whatsapp_calls c LEFT JOIN whatsapp_call_recording_settings s ON s.account_id = c.account_id
      WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.status = 'accepted' AND c.answered_by = ${userId}::uuid`;
    if (!call) throw notFound();
    if (!call.mode || call.mode === 'off') return { reason: 'off' };
    if (call.mode === 'ask' && !input.manual) return { reason: 'ask' };
    if (!storageConfigured()) throw new RecordingError('storage_unavailable', 503);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO whatsapp_call_recordings(account_id, call_id, recorded_by, mime_type, notice_state)
      VALUES(${accountId}::uuid, ${callId}::uuid, ${userId}::uuid, ${input.mimeType}, ${call.notice ? 'queued' : 'none'})
      ON CONFLICT (account_id, call_id) WHERE call_id IS NOT NULL DO NOTHING RETURNING id::text AS id`;
    if (!row) return { reason: 'exists' };
    await audit(tx, accountId, userId, 'calls.recording.started', callId, { recording_id: row.id });
    return { id: row.id, notice: call.notice };
  });
  if ('reason' in started) return { recording: false, reason: started.reason };
  if (started.notice) {
    try {
      await enqueueJob(NOTICE_JOB, { recordingId: started.id }, { tenantId: accountId, dedupeKey: `call-recording-notice:${started.id}` });
    } catch {
      console.error('[call-recording] notice not queued', { recordingId: started.id });
      await setNotice(accountId, started.id, 'failed');
    }
  }
  return { recording: true, recording_id: started.id, chunk_ms: RECORDING_CHUNK_MS, bitrate: RECORDING_BITRATE };
}

interface UploadRow { id: string; next_chunk: number; byte_size: number }

/** This member's open recording of the call, while uploads are taken: during the call and shortly after it ended. */
async function uploadRow(accountId: string, userId: string, callId: string): Promise<UploadRow | null> {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<UploadRow[]>`
    SELECT r.id::text AS id, r.next_chunk, r.byte_size::int AS byte_size
    FROM whatsapp_call_recordings r JOIN whatsapp_calls c ON c.account_id = r.account_id AND c.id = r.call_id
    WHERE r.account_id = ${accountId}::uuid AND r.call_id = ${callId}::uuid AND r.recorded_by = ${userId}::uuid AND r.status = 'recording'
      AND (c.status = 'accepted' OR c.ended_at > now() - make_interval(secs => ${UPLOAD_GRACE_SECONDS}::int))`);
  return row ?? null;
}

export interface ChunkResult { stored: boolean; next: number }

/** Stores chunk `index` of the recording. Chunks arrive in order; one sent twice is stored once. */
export async function storeChunk(member: Member, callId: string, index: number, bytes: Uint8Array): Promise<ChunkResult> {
  const { accountId, userId } = member;
  if (!bytes.byteLength) throw new RecordingError('invalid', 400);
  const row = await uploadRow(accountId, userId, callId);
  if (!row) throw notFound();
  if (index < row.next_chunk) return { stored: false, next: row.next_chunk };
  if (index > row.next_chunk) throw new RecordingError('out_of_order', 409, row.next_chunk);
  if (index >= MAX_CHUNKS || row.byte_size + bytes.byteLength > MAX_RECORDING_BYTES) {
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET partial = true, updated_at = now()
      WHERE account_id = ${accountId}::uuid AND id = ${row.id}::uuid`);
    throw new RecordingError('too_large', 413);
  }
  const key = callRecordingChunkKey(accountId, row.id, index);
  await putPrivateObjectOnce(key, bytes, 'application/octet-stream');
  const updated = await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings
    SET next_chunk = next_chunk + 1, byte_size = byte_size + ${bytes.byteLength}::int, updated_at = now()
    WHERE account_id = ${accountId}::uuid AND id = ${row.id}::uuid AND next_chunk = ${index}::int AND status = 'recording'`);
  if (updated) return { stored: true, next: index + 1 };
  const now = await uploadRow(accountId, userId, callId);
  if (now?.id === row.id) return { stored: false, next: now.next_chunk };
  // The recording was closed while this chunk was on its way: it is not part of it.
  if ((await loadRecording(accountId, row.id))?.next_chunk !== index + 1) await deletePrivateObjects([key]);
  throw notFound();
}

const queueFinalize = (accountId: string, recordingId: string, suffix = '') =>
  enqueueJob(FINALIZE_JOB, { recordingId }, { tenantId: accountId, dedupeKey: `call-recording-finalize:${recordingId}${suffix}` });

type CompleteStatus = 'processing' | 'ready' | 'empty';

/**
 * The browser has sent everything it will: the job that joins the chunks is queued before this answers. With nothing
 * counted the row goes, after the first chunk's object: it may be stored although its count was never written.
 */
export async function completeRecording(member: Member, callId: string, input: { partial: boolean }): Promise<{ status: CompleteStatus }> {
  const { accountId, userId } = member;
  const row = await worker(accountId, async (tx): Promise<{ id: string; status: CompleteStatus }> => {
    const [found] = await tx.$queryRaw<{ id: string; status: string; next_chunk: number }[]>`
      SELECT id::text AS id, status, next_chunk FROM whatsapp_call_recordings
      WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND recorded_by = ${userId}::uuid FOR UPDATE`;
    if (!found || found.status === 'failed') throw notFound();
    if (found.status !== 'recording') return { id: found.id, status: found.status as CompleteStatus };
    await tx.$executeRaw`UPDATE whatsapp_call_recordings SET status = 'processing', ended_at = now(),
      partial = partial OR ${input.partial}::boolean, updated_at = now() WHERE account_id = ${accountId}::uuid AND id = ${found.id}::uuid`;
    return { id: found.id, status: found.next_chunk === 0 ? 'empty' : 'processing' };
  });
  if (row.status === 'empty') {
    try {
      await deleteKeys(chunkKeys(accountId, { id: row.id, next_chunk: 0 }));
      await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM whatsapp_call_recordings WHERE account_id = ${accountId}::uuid AND id = ${row.id}::uuid`);
    } catch {
      // The row is closed and still there: the hourly sweep settles it and deletes the object.
      console.error('[call-recording] empty recording not removed', { recordingId: row.id });
    }
  }
  if (row.status === 'processing') await queueFinalize(accountId, row.id);
  return { status: row.status };
}

// ---- jobs ------------------------------------------------------------------------------------------------------

interface RecordingRow { id: string; status: string; mime_type: string; next_chunk: number; chunks_purged: boolean }

async function loadRecording(accountId: string, recordingId: string): Promise<RecordingRow | null> {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<RecordingRow[]>`
    SELECT id::text AS id, status, mime_type, next_chunk, (chunks_purged_at IS NOT NULL) AS chunks_purged
    FROM whatsapp_call_recordings WHERE account_id = ${accountId}::uuid AND id = ${recordingId}::uuid`);
  return row ?? null;
}

/** Every chunk key that may exist: the counted ones, and one whose upload was never counted. */
function chunkKeys(accountId: string, row: Pick<RecordingRow, 'id' | 'next_chunk'>): string[] {
  return Array.from({ length: Math.min(row.next_chunk + 1, MAX_CHUNKS) }, (_, i) => callRecordingChunkKey(accountId, row.id, i));
}

async function deleteKeys(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1_000) await deletePrivateObjects(keys.slice(i, i + 1_000));
}

async function readChunk(accountId: string, recordingId: string, index: number): Promise<Buffer | null> {
  try {
    const { body } = await getPrivateObject(callRecordingChunkKey(accountId, recordingId, index));
    return Buffer.from(await new Response(body).arrayBuffer());
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

const READ_PARALLEL = 8;

/** The chunks in order, up to the first one that is missing. At most MAX_RECORDING_BYTES in memory. */
async function joinChunks(accountId: string, row: RecordingRow): Promise<{ audio: Buffer; count: number }> {
  const parts: Buffer[] = [];
  for (let from = 0; from < row.next_chunk; from += READ_PARALLEL) {
    const size = Math.min(READ_PARALLEL, row.next_chunk - from);
    const batch = await Promise.all(Array.from({ length: size }, (_, i) => readChunk(accountId, row.id, from + i)));
    const gap = batch.indexOf(null);
    parts.push(...(gap < 0 ? batch : batch.slice(0, gap)) as Buffer[]);
    if (gap >= 0) break;
  }
  return { audio: Buffer.concat(parts), count: parts.length };
}

/**
 * Joins a recording's chunks into one object, marks it ready and deletes the chunks. Safe to run again at any point:
 * the joined object is written once, and only a 'processing' row changes. A storage error throws so the job retries.
 */
export async function finalizeRecording(accountId: string, recordingId: string): Promise<void> {
  const before = await loadRecording(accountId, recordingId);
  let row = before;
  if (before?.status === 'processing') {
    const { audio, count } = await joinChunks(accountId, before);
    if (count) await putPrivateObjectOnce(callRecordingKey(accountId, recordingId), audio, before.mime_type);
    // The call's talk time, but never longer than the audio there is (a held or partly recorded call is shorter).
    const audioSeconds = Math.ceil((count * RECORDING_CHUNK_MS) / 1_000);
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings r SET
        status = ${count ? 'ready' : 'failed'}, byte_size = ${audio.byteLength}::int, partial = r.partial OR ${count < before.next_chunk}::boolean,
        duration_seconds = LEAST(${audioSeconds}::int, GREATEST(0, COALESCE(
          (SELECT c.duration_seconds FROM whatsapp_calls c WHERE c.account_id = r.account_id AND c.id = r.call_id),
          round(EXTRACT(EPOCH FROM r.ended_at - r.started_at))::int))),
        updated_at = now()
      WHERE r.account_id = ${accountId}::uuid AND r.id = ${recordingId}::uuid AND r.status = 'processing'`);
    row = await loadRecording(accountId, recordingId);
    // Removed or given up meanwhile: nothing would ever lead to the joined audio.
    if (!row) await deleteKeys([callRecordingKey(accountId, recordingId), ...chunkKeys(accountId, before)]);
    else if (row.status === 'failed' && count) await deleteKeys([callRecordingKey(accountId, recordingId)]);
    console.info('[call-recording] finalized', { recordingId, status: row?.status ?? 'gone', chunks: count });
  }
  if (row?.status === 'ready' && !row.chunks_purged) {
    // First, so that a crash before the purge runs it again (one recording is queued once, ever).
    await enqueueForReadyRecording(accountId, recordingId);
    await deleteKeys(chunkKeys(accountId, row));
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET chunks_purged_at = now(), updated_at = now()
      WHERE account_id = ${accountId}::uuid AND id = ${recordingId}::uuid`);
  }
}

type NoticeState = 'sent' | 'skipped' | 'failed' | 'uncertain';

async function setNotice(accountId: string, recordingId: string, state: NoticeState): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET notice_state = ${state}, updated_at = now()
    WHERE account_id = ${accountId}::uuid AND id = ${recordingId}::uuid`);
}

/**
 * The "this call is recorded" text, once per recording, through an outbound intent. Skipped when our send path sees no
 * open 24-hour window (a call alone does not open it), and for a blocked or opted-out contact. An unclear result is
 * never sent again on its own; 'uncertain' is let through here only so an admin's "send again" (which frees the
 * intent and queues the job once more) works, and otherwise meets the same open intent and sends nothing.
 */
export async function sendRecordingNotice(accountId: string, recordingId: string): Promise<void> {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<{
    state: string; conversation_id: string | null; text: string | null; refused: boolean;
  }[]>`SELECT r.notice_state AS state, c.conversation_id::text AS conversation_id,
      CASE WHEN s.notice_enabled THEN s.notice_text END AS text,
      (ct.id IS NULL OR ct.blocked_at IS NOT NULL OR ct.opted_out_at IS NOT NULL) AS refused
    FROM whatsapp_call_recordings r
    LEFT JOIN whatsapp_calls c ON c.account_id = r.account_id AND c.id = r.call_id
    LEFT JOIN conversations cv ON cv.account_id = c.account_id AND cv.id = c.conversation_id
    LEFT JOIN contacts ct ON ct.account_id = cv.account_id AND ct.id = cv.contact_id
    LEFT JOIN whatsapp_call_recording_settings s ON s.account_id = r.account_id
    WHERE r.account_id = ${accountId}::uuid AND r.id = ${recordingId}::uuid`);
  if (!row || (row.state !== 'queued' && row.state !== 'uncertain')) return;
  const { conversation_id: conversationId, text } = row;
  let state: NoticeState;
  if (!callRecordingEnabled() || !conversationId || !text || row.refused) state = 'skipped';
  else {
    try {
      const outcome = await dispatchOnce<{ refused?: string }>(accountId, `call-recording-notice:${recordingId}`, async () => {
        try {
          await sendMessageToConversation(createAdminClient({ accountId, role: 'owner' }), accountId,
            { conversationId, messageType: 'text', contentText: text });
          return {};
        } catch (error) {
          // Refused before Meta (window, number, contact). A Meta failure may have been delivered.
          if (error instanceof SendMessageError && error.code !== 'meta_error' && error.code !== 'internal' && error.status < 500) return { refused: error.code };
          throw error;
        }
      });
      state = outcome?.refused ? 'skipped' : 'sent';
    } catch (error) {
      if (error instanceof UncertainDispatchError) state = 'uncertain';
      else if (error instanceof MetaApiError) state = 'failed';
      else throw error;
    }
  }
  await setNotice(accountId, recordingId, state);
  console.info('[call-recording] notice', { recordingId, outcome: state });
}

/**
 * The hourly clean-up of one workspace (data-retention.ts), whether the switch is on or off: finishes recordings whose
 * tab went away, retries or gives up on stuck ones, deletes the audio of failed ones (nobody can play it), and deletes
 * (objects first, then rows) what is past the workspace's retention or lost its call. Returns rows removed.
 */
export async function sweepCallRecordings(accountId: string): Promise<number> {
  const stale = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`UPDATE whatsapp_call_recordings r
    SET status = 'processing', partial = true, ended_at = now(), updated_at = now()
    WHERE r.account_id = ${accountId}::uuid AND r.status = 'recording' AND (
      r.call_id IS NULL OR r.started_at < now() - make_interval(hours => ${STALE_RECORDING_HOURS}::int)
      OR EXISTS (SELECT 1 FROM whatsapp_calls c WHERE c.account_id = r.account_id AND c.id = r.call_id
        AND c.ended_at < now() - make_interval(mins => ${STALE_RECORDING_MINUTES}::int)))
    RETURNING r.id::text AS id`);
  for (const { id } of stale) await queueFinalize(accountId, id);

  await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET status = 'failed', updated_at = now()
    WHERE account_id = ${accountId}::uuid AND status = 'processing' AND ended_at < now() - make_interval(hours => ${FAILED_AFTER_HOURS}::int)`);
  const stuck = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_call_recordings
    WHERE account_id = ${accountId}::uuid AND ((status = 'processing' AND ended_at < now() - make_interval(mins => ${STALE_PROCESSING_MINUTES}::int))
      OR (status = 'ready' AND chunks_purged_at IS NULL AND updated_at < now() - make_interval(mins => ${STALE_PROCESSING_MINUTES}::int)))
    LIMIT ${RECORDING_SWEEP_BATCH}`);
  const hour = new Date().toISOString().slice(0, 13);
  for (const { id } of stuck) await queueFinalize(accountId, id, `:${hour}`);

  const failed = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; next_chunk: number }[]>`SELECT id::text AS id, next_chunk
    FROM whatsapp_call_recordings WHERE account_id = ${accountId}::uuid AND status = 'failed' AND chunks_purged_at IS NULL
    ORDER BY started_at LIMIT ${RECORDING_SWEEP_BATCH}`);
  if (failed.length) {
    await deleteKeys(failed.flatMap((row) => [callRecordingKey(accountId, row.id), ...chunkKeys(accountId, row)]));
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET chunks_purged_at = now(), updated_at = now()
      WHERE account_id = ${accountId}::uuid AND id = ANY(${failed.map((row) => row.id)}::uuid[])`);
  }

  let removed = 0;
  // Settled rows only: one still being joined settles within a day and goes then, so a job never writes audio back.
  for (let pass = 0; pass < 20; pass++) {
    const rows = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; next_chunk: number; chunks_purged: boolean }[]>`
      SELECT r.id::text AS id, r.next_chunk, (r.chunks_purged_at IS NOT NULL) AS chunks_purged FROM whatsapp_call_recordings r
      WHERE r.account_id = ${accountId}::uuid AND r.status IN ('ready', 'failed') AND (r.call_id IS NULL
        OR r.started_at < now() - make_interval(days => COALESCE((SELECT s.retention_days FROM whatsapp_call_recording_settings s
          WHERE s.account_id = r.account_id), ${DEFAULT_RETENTION_DAYS}::int)))
      ORDER BY r.started_at LIMIT ${RECORDING_SWEEP_BATCH}`);
    if (!rows.length) break;
    await deleteKeys(rows.flatMap((row) => [callRecordingKey(accountId, row.id), ...(row.chunks_purged ? [] : chunkKeys(accountId, row))]));
    removed += await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM whatsapp_call_recordings
      WHERE account_id = ${accountId}::uuid AND id = ANY(${rows.map((row) => row.id)}::uuid[])`);
    if (rows.length < RECORDING_SWEEP_BATCH) break;
  }
  return removed;
}

// ---- playback and delete ---------------------------------------------------------------------------------------

export interface OpenRecording { id: string; mime_type: string; byte_size: number }

const VISIBLE = Prisma.raw(callVisibleSql('c'));

async function visibleRecording(ctx: TenantContext, callId: string, statuses: string[]) {
  const [row] = await withTenant(ctx, (tx) => tx.$queryRaw<(OpenRecording & { next_chunk: number; chunks_purged: boolean })[]>(Prisma.sql`
    SELECT r.id::text AS id, r.mime_type, r.byte_size::int AS byte_size, r.next_chunk, (r.chunks_purged_at IS NOT NULL) AS chunks_purged
    FROM whatsapp_call_recordings r JOIN whatsapp_calls c ON c.account_id = r.account_id AND c.id = r.call_id
    WHERE r.account_id = ${ctx.accountId}::uuid AND r.call_id = ${callId}::uuid AND r.status = ANY(${statuses}::text[]) AND ${VISIBLE}`));
  if (!row) throw notFound();
  return row;
}

/** The finished recording of a call this member may see. Anything else is not found. */
export async function openRecording(ctx: TenantContext, callId: string): Promise<OpenRecording> {
  const { id, mime_type, byte_size } = await visibleRecording(ctx, callId, ['ready']);
  return { id, mime_type, byte_size };
}

/**
 * Audits a play (or the reading of a transcript) once per member and call in PLAY_AUDIT_MINUTES. Through the worker role, because row level security
 * shows audit rows to admins only: an agent's own check would never find the earlier one. The lock is for the requests one play sends at the same
 * time: without it each would find no earlier row and write its own.
 */
export async function auditPlayback(ctx: TenantContext & { userId: string }, callId: string,
  action: 'calls.recording.played' | 'calls.transcript.viewed' = 'calls.recording.played'): Promise<void> {
  await worker(ctx.accountId, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`call-play:${action}:${ctx.userId}:${callId}`}, 0))`;
    const seen = await tx.$queryRaw<unknown[]>`SELECT 1 FROM audit_logs WHERE account_id = ${ctx.accountId}::uuid
      AND created_at > now() - make_interval(mins => ${PLAY_AUDIT_MINUTES}::int) AND action = ${action}
      AND user_id = ${ctx.userId}::uuid AND resource_id = ${callId} LIMIT 1`;
    if (!seen.length) await audit(tx, ctx.accountId, ctx.userId, action, callId);
  });
}

/** An admin deletes a settled recording for good: the audio first, then the row. The call itself stays. */
export async function deleteRecording(ctx: TenantContext & { userId: string }, callId: string): Promise<void> {
  const row = await visibleRecording(ctx, callId, ['ready', 'failed']);
  await deleteKeys([callRecordingKey(ctx.accountId, row.id), ...(row.chunks_purged ? [] : chunkKeys(ctx.accountId, row))]);
  await worker(ctx.accountId, async (tx) => {
    await tx.$executeRaw`DELETE FROM whatsapp_call_recordings WHERE account_id = ${ctx.accountId}::uuid AND id = ${row.id}::uuid`;
    await audit(tx, ctx.accountId, ctx.userId, 'calls.recording.deleted', callId, { recording_id: row.id });
  });
}
