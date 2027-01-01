/**
 * Call transcripts (v2.0-e2), server only: what was said in a recorded call, written out by the shared speech-to-text
 * module (src/lib/ai/transcribe). Queued when a recording becomes ready (recordings.ts) or when a member asks.
 *
 * Roles: whatsapp_call_transcripts is written only by the worker role; members read it through a call they can see, the
 * same rule as the recording. The row and its job commit together. A finished job only ever UPDATEs its own request: when
 * the recording, the call or the contact was deleted meanwhile there is no row, and the text is dropped.
 *
 * The text is customer content: never in logs, job payloads, events, audit rows or the call list. Nothing is sent to anyone.
 * With a finished text, and only while a workspace has it on, the reading of contact details is queued too (v3.4-b, src/lib/ai/call-details.ts).
 */
import { Prisma } from '@prisma/client';

import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import { logAiEvent } from '@/lib/ai/log';
import { checkMemberLimit } from '@/lib/ai/member-limits';
import { transcribeAudio, transcribeHoldTokens, TranscribeError, type Transcript, type TranscribeErrorCode } from '@/lib/ai/transcribe';
import { MAX_AUDIO_BYTES } from '@/lib/ai/transcribe/audio';
import { readCapped } from '@/lib/media/load-message-media';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { callRecordingKey } from '@/lib/storage/policy';
import { getPrivateObject, isMissingObject, storageConfigured } from '@/lib/storage/server';
import { callVisibleSql, mayAskForTranscript } from './call-list';
import { CallError } from './errors';
import { callTranscriptsConfigured } from './transcript-flag';
import {
  CALL_TRANSCRIPT_MAX_CHARS, CALL_TRANSCRIPT_MAX_REQUESTS, CALL_TRANSCRIPT_MAX_SECONDS, CALL_TRANSCRIPT_STALE_MINUTES,
  CALL_TRANSCRIPT_TIMEOUT_MS, FINAL_TRANSCRIPT_ERRORS, transcriptState, type CallTranscriptState, type TranscriptStateRow,
} from './transcript-limits';

export const TRANSCRIBE_JOB = 'whatsapp.call_transcribe';
export const CALL_DETAILS_JOB = 'ai.call_details';
const MAX_ATTEMPTS = 3;
/** One transcript at a time, in all workspaces: one can take minutes, and campaigns share the few bulk slots. */
const LANE_KEY = 'call-transcribe';

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

// ---- queueing --------------------------------------------------------------------------------------------------

export type EnqueueResult = 'queued' | 'exists' | 'limit' | 'not_available';

/**
 * `requestedBy` null: when the recording became ready, at most once ever. A member's request also restarts one that failed
 * or got stuck. The caller checks the deployment (callTranscriptsConfigured) and what the member may see.
 */
export async function enqueueCallTranscript(input: { accountId: string; recordingId: string; requestedBy: string | null }): Promise<EnqueueResult> {
  const { accountId, recordingId, requestedBy } = input;
  const retryable = Prisma.sql`((tr.status = 'failed' AND NOT (COALESCE(tr.error_code, '') = ANY(${[...FINAL_TRANSCRIPT_ERRORS]}::text[])))
    OR (tr.status = 'pending' AND tr.updated_at < now() - make_interval(mins => ${CALL_TRANSCRIPT_STALE_MINUTES}::int)))`;
  return worker(accountId, async (tx): Promise<EnqueueResult> => {
    // FOR SHARE waits for a delete of this recording, so no row is added for one that is going.
    const [recording] = await tx.$queryRaw<{ call_id: string }[]>`
      SELECT r.call_id::text AS call_id FROM whatsapp_call_recordings r
      JOIN whatsapp_call_recording_settings s ON s.account_id = r.account_id AND s.transcripts_enabled
      WHERE r.account_id = ${accountId}::uuid AND r.id = ${recordingId}::uuid AND r.status = 'ready' AND r.call_id IS NOT NULL
      FOR SHARE OF r`;
    if (!recording) return 'not_available';
    // Still in the queue, only slow: waits on, and costs no request.
    await tx.$executeRaw`UPDATE whatsapp_call_transcripts tr SET updated_at = now()
      WHERE tr.account_id = ${accountId}::uuid AND tr.recording_id = ${recordingId}::uuid AND tr.status = 'pending' AND ${retryable}
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'call-transcribe:' || tr.recording_id || ':' || tr.requests AND j.status IN ('pending', 'running'))`;
    const onConflict = requestedBy === null ? Prisma.sql`DO NOTHING` : Prisma.sql`DO UPDATE SET status = 'pending', requests = tr.requests + 1,
      error_code = NULL, requested_by = EXCLUDED.requested_by, updated_at = now()
      WHERE tr.requests < ${CALL_TRANSCRIPT_MAX_REQUESTS}::int AND ${retryable}`;
    const [queued] = await tx.$queryRaw<{ requests: number }[]>`
      INSERT INTO whatsapp_call_transcripts AS tr (account_id, recording_id, call_id, requested_by)
      VALUES(${accountId}::uuid, ${recordingId}::uuid, ${recording.call_id}::uuid, ${requestedBy}::uuid)
      ON CONFLICT (account_id, recording_id) ${onConflict} RETURNING tr.requests::int AS requests`;
    if (!queued) {
      if (requestedBy === null) return 'exists';
      const [row] = await tx.$queryRaw<{ retryable: boolean }[]>`SELECT ${retryable} AS retryable FROM whatsapp_call_transcripts tr
        WHERE tr.account_id = ${accountId}::uuid AND tr.recording_id = ${recordingId}::uuid`;
      return row?.retryable ? 'limit' : 'exists';
    }
    await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts, lane_key)
      VALUES(${TRANSCRIBE_JOB}, ${accountId}::uuid, ${JSON.stringify({ recordingId, request: queued.requests })}::jsonb,
        ${`call-transcribe:${recordingId}:${queued.requests}`}, ${MAX_ATTEMPTS}, ${LANE_KEY}) ON CONFLICT (dedupe_key) DO NOTHING`;
    if (requestedBy !== null) {
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES(${accountId}::uuid, ${requestedBy}::uuid, 'calls.transcript.requested', ${recording.call_id},
          ${JSON.stringify({ recording_id: recordingId })}::jsonb)`;
    }
    return 'queued';
  });
}

/**
 * Before a member's request is queued (only when readTranscript says they can ask): throws AiMemberLimitError when it would pass their
 * own limit, so it uses up none of the recording's requests. On the worker client: a member may not read the limits. The job checks again.
 */
export async function requireCallTranscriptRoom(accountId: string, memberId: string, recordingId: string): Promise<void> {
  await worker(accountId, async (tx) => {
    const [recording] = await tx.$queryRaw<{ seconds: number | null }[]>`SELECT duration_seconds AS seconds FROM whatsapp_call_recordings
      WHERE account_id = ${accountId}::uuid AND id = ${recordingId}::uuid`;
    if (recording) await checkMemberLimit(tx, accountId, memberId, transcribeHoldTokens(recording.seconds ?? 0));
  });
}

/** Queues a recording that just became ready. Never throws: a transcript is an extra and must not stop the recording from settling. */
export async function enqueueForReadyRecording(accountId: string, recordingId: string): Promise<void> {
  try {
    if (callTranscriptsConfigured()) await enqueueCallTranscript({ accountId, recordingId, requestedBy: null });
  } catch (error) {
    logAiEvent({ feature: 'call_transcribe', reason: 'enqueue_failed', accountId, error });
  }
}

// ---- reading ---------------------------------------------------------------------------------------------------

export interface CallTranscriptView extends CallTranscriptState { recording_id: string; text: string | null; language: string | null }

const VISIBLE = Prisma.raw(callVisibleSql('c'));

/** The transcript of a call this member may see; asking for one also needs `ai.assist`. Not found without a finished recording. */
export async function readTranscript(ctx: TenantContext, callId: string): Promise<CallTranscriptView> {
  const { row, mayAsk } = await withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<(TranscriptStateRow & {
      recording_id: string; text: string | null; language: string | null; enabled: boolean;
    })[]>`
    SELECT r.id::text AS recording_id, tr.status, tr.error_code, tr.requests::int AS requests, tr.text, tr.language,
      tr.updated_at < now() - make_interval(mins => ${CALL_TRANSCRIPT_STALE_MINUTES}::int) AS stale, COALESCE(s.transcripts_enabled, false) AS enabled
    FROM whatsapp_call_recordings r JOIN whatsapp_calls c ON c.account_id = r.account_id AND c.id = r.call_id
    LEFT JOIN whatsapp_call_transcripts tr ON tr.account_id = r.account_id AND tr.recording_id = r.id
    LEFT JOIN whatsapp_call_recording_settings s ON s.account_id = r.account_id
    WHERE r.account_id = ${ctx.accountId}::uuid AND r.call_id = ${callId}::uuid AND r.status = 'ready' AND ${VISIBLE}`;
    return { row, mayAsk: await mayAskForTranscript(tx, ctx) };
  });
  if (!row) throw new CallError('not_found', 404);
  return { recording_id: row.recording_id, ...transcriptState(row, row.enabled && mayAsk && callTranscriptsConfigured()), text: row.text, language: row.language };
}

// ---- job -------------------------------------------------------------------------------------------------------

type Outcome = { status: 'failed'; errorCode: string } | ({ status: 'ready' | 'empty' } & Transcript);

/** Stores the result of request `request` while the row still waits for it, and queues what reads a finished text in the same transaction. */
async function finish(accountId: string, recordingId: string, request: number, outcome: Outcome): Promise<void> {
  const ok = outcome.status === 'failed' ? null : outcome;
  const language = ok?.language && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(ok.language) ? ok.language : null;
  await worker(accountId, async (tx) => {
    const stored = await tx.$executeRaw`
    UPDATE whatsapp_call_transcripts SET status = ${outcome.status}, text = ${ok?.status === 'ready' ? ok.text : null}, language = ${language},
      error_code = ${outcome.status === 'failed' ? outcome.errorCode : null}, provider = ${ok?.provider ?? null}, model = ${ok?.model ?? null},
      duration_seconds = ${ok?.durationSeconds ?? null}::int, updated_at = now()
    WHERE account_id = ${accountId}::uuid AND recording_id = ${recordingId}::uuid AND status = 'pending' AND requests = ${request}::int`;
    if (!stored || ok?.status !== 'ready' || !aiContactDetailsEnabled()) return;
    // Ids only: the job reads the text and the contact itself.
    await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts, lane_key)
      SELECT ${CALL_DETAILS_JOB}, s.account_id, ${JSON.stringify({ recordingId, request })}::jsonb,
        ${`call-details:${recordingId}:${request}`}, ${MAX_ATTEMPTS}, ${LANE_KEY}
      FROM ai_workspace_settings s WHERE s.account_id = ${accountId}::uuid AND s.call_details_enabled AND s.call_detail_fields <> '[]'::jsonb
      ON CONFLICT (dedupe_key) DO NOTHING`;
  });
}

async function loadRecordingAudio(accountId: string, recordingId: string): Promise<Uint8Array> {
  if (!storageConfigured()) throw new TranscribeError('unavailable');
  try {
    return await readCapped((await getPrivateObject(callRecordingKey(accountId, recordingId))).body);
  } catch (error) {
    if (error instanceof TranscribeError) throw error;
    throw new TranscribeError(isMissingObject(error) ? 'media_missing' : 'unavailable');
  }
}

/**
 * 'whatsapp.call_transcribe': writes out one recording. Reads the row again first, so a deleted recording, a second run or
 * an older request ends without a provider call, and so does a switch turned off meanwhile. Only codes are logged or
 * thrown: the queue stores a thrown message, and a database error can carry the row it was writing.
 */
export async function handleCallTranscribeJob(accountId: string, payload: { recordingId: string; request: unknown },
  meta: { attempts: number; maxAttempts: number }): Promise<void> {
  const { recordingId } = payload;
  const request = Number(payload.request);
  if (!Number.isInteger(request) || request < 1 || request > CALL_TRANSCRIPT_MAX_REQUESTS) {
    return logAiEvent({ feature: 'call_transcribe', reason: 'invalid_payload', accountId });
  }
  const row = await worker(accountId, async (tx) => {
    // Its wait is over: the stale limit counts from here.
    const waiting = await tx.$executeRaw`UPDATE whatsapp_call_transcripts SET updated_at = now()
      WHERE account_id = ${accountId}::uuid AND recording_id = ${recordingId}::uuid AND status = 'pending' AND requests = ${request}::int`;
    if (!waiting) return undefined;
    const [found] = await tx.$queryRaw<{
      seconds: number | null; byte_size: number; conversation_id: string | null; requested_by: string | null; enabled: boolean;
    }[]>`
    SELECT r.duration_seconds AS seconds, r.byte_size::int AS byte_size, c.conversation_id::text AS conversation_id,
      tr.requested_by::text AS requested_by,
      COALESCE(s.transcripts_enabled, false) AS enabled
    FROM whatsapp_call_transcripts tr
    JOIN whatsapp_call_recordings r ON r.account_id = tr.account_id AND r.id = tr.recording_id AND r.status = 'ready'
    JOIN whatsapp_calls c ON c.account_id = tr.account_id AND c.id = tr.call_id
    LEFT JOIN whatsapp_call_recording_settings s ON s.account_id = tr.account_id
    WHERE tr.account_id = ${accountId}::uuid AND tr.recording_id = ${recordingId}::uuid AND tr.status = 'pending' AND tr.requests = ${request}::int`;
    return found;
  });
  if (!row) return;

  const store = async (outcome: Outcome) => {
    try {
      await finish(accountId, recordingId, request, outcome);
    } catch (error) {
      logAiEvent({ feature: 'call_transcribe', reason: 'store_failed', accountId, error });
      throw new Error('Call transcript not stored');
    }
  };
  const fail = async (code: TranscribeErrorCode) => {
    await store({ status: 'failed', errorCode: code });
    logAiEvent({ feature: 'call_transcribe', reason: code, accountId });
  };
  if (!row.enabled || !callTranscriptsConfigured()) return fail('switched_off');
  if ((row.seconds ?? 0) > CALL_TRANSCRIPT_MAX_SECONDS) return fail('too_long');
  if (row.byte_size > MAX_AUDIO_BYTES) return fail('too_large');

  let result: Transcript;
  try {
    result = await transcribeAudio({
      accountId, bytes: await loadRecordingAudio(accountId, recordingId), conversationId: row.conversation_id,
      memberId: row.requested_by,
      // Once per request, whatever its attempts: asking again is checked against the AI budget again.
      sourceKey: `task:call-transcript:${recordingId}:${request}`,
      maxSeconds: CALL_TRANSCRIPT_MAX_SECONDS, durationSeconds: row.seconds ?? undefined,
      timeoutMs: CALL_TRANSCRIPT_TIMEOUT_MS, maxChars: CALL_TRANSCRIPT_MAX_CHARS, cutOffIsFinal: true,
    });
  } catch (error) {
    // Anything that is not a TranscribeError is ours (a database error): worth a retry, and never shown as it is.
    const known = error instanceof TranscribeError ? error : new TranscribeError('unavailable');
    if (!known.transient || meta.attempts >= meta.maxAttempts) return fail(known.code);
    throw new Error(`Call not written out: ${known.code}`);
  }
  await store({ ...result, status: result.text ? 'ready' : 'empty' });
}
