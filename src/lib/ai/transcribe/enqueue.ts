// Queues a voice note for writing out. The 'pending' row and its job are written in one worker transaction, so either both
// exist or neither, before anything is acknowledged. One job per message and request (dedupe key); no provider call here.

import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { pauseActive } from '@/lib/inbox/pause-state';
import { conversationLaneKey } from '@/lib/jobs/lanes';
import { logAiEvent } from '../log';
import { checkMemberLimit } from '../member-limits';
import { transcribeHoldTokens } from './index';
import {
  AI_TRANSCRIBE_JOB, MAX_TRANSCRIBE_REQUESTS, STALE_PENDING_MINUTES, TRANSCRIBE_MAX_ATTEMPTS, VOICE_DEADLINE_MS, VOICE_FOLLOWUP_JOB,
  VOICE_FOLLOWUP_MAX_ATTEMPTS, voiceFollowUpKey, type VoiceFollowUpPayload,
} from './job-contract';
import { transcribeOffered, transcriptsAvailable } from './repo';

export type EnqueueResult = 'queued' | 'exists' | 'not_audio' | 'limit';

interface EnqueueInput { accountId: string; messageId: string; requestedBy: string | null }

/** A note that failed, or whose worker died. */
const RETRYABLE = Prisma.sql`(tr.status='failed' OR (tr.status='pending' AND tr.updated_at < now() - make_interval(mins => ${STALE_PENDING_MINUTES}::int)))`;

/**
 * `requestedBy` null: when the message arrived, at most once ever. A member's request also restarts a note that failed or
 * got stuck, up to MAX_TRANSCRIBE_REQUESTS times. The caller checks availability and what the member may see.
 */
export function enqueueTranscription(input: EnqueueInput): Promise<EnqueueResult> {
  return withTenant({ accountId: input.accountId, role: 'owner' }, (tx) => enqueueTranscriptionTx(tx, input), getWorkerPrisma());
}

/**
 * Before a member's request is queued: throws AiMemberLimitError when it would pass their own limit, so it uses up none of the
 * note's requests. Checks nothing when the request would queue nothing. On the worker client: a member may not read the limits.
 * How long the note is is only known from its audio, so the job checks again, with a hold.
 */
export async function requireTranscriptionRoom(accountId: string, memberId: string, messageId: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ open: boolean }[]>`SELECT (tr.requests < ${MAX_TRANSCRIBE_REQUESTS}::int AND ${RETRYABLE}) AS open
      FROM message_transcripts tr WHERE tr.account_id=${accountId}::uuid AND tr.message_id=${messageId}::uuid`;
    if (!row || row.open) await checkMemberLimit(tx, accountId, memberId, transcribeHoldTokens(0));
  }, getWorkerPrisma());
}

/** enqueueTranscription inside the caller's worker transaction. */
export async function enqueueTranscriptionTx(tx: TenantTransaction, input: EnqueueInput): Promise<EnqueueResult> {
  const { accountId, messageId, requestedBy } = input;
  // FOR SHARE waits for a delete notice clearing this message, so no row is added for a message that was just deleted.
  const [message] = await tx.$queryRaw<{ conversation_id: string }[]>`
    SELECT conversation_id::text AS conversation_id FROM messages
    WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND sender_type='customer' AND content_type='audio'
      AND media_url IS NOT NULL AND deleted_by_customer_at IS NULL AND deleted_in_phone_app_at IS NULL
    FOR SHARE`;
  if (!message) return 'not_audio';
  const onConflict = requestedBy === null ? Prisma.sql`DO NOTHING` : Prisma.sql`DO UPDATE SET status='pending', requests=tr.requests+1,
    error_code=NULL, requested_by=EXCLUDED.requested_by, updated_at=now() WHERE tr.requests < ${MAX_TRANSCRIBE_REQUESTS}::int AND ${RETRYABLE}`;
  const [queued] = await tx.$queryRaw<{ requests: number }[]>`
    INSERT INTO message_transcripts AS tr (account_id, message_id, requested_by)
    VALUES(${accountId}::uuid, ${messageId}::uuid, ${requestedBy}::uuid)
    ON CONFLICT (account_id, message_id) ${onConflict} RETURNING tr.requests::int AS requests`;
  if (!queued) {
    if (requestedBy === null) return 'exists';
    const [row] = await tx.$queryRaw<{ retryable: boolean }[]>`SELECT ${RETRYABLE} AS retryable FROM message_transcripts tr
      WHERE tr.account_id=${accountId}::uuid AND tr.message_id=${messageId}::uuid`;
    return row?.retryable ? 'limit' : 'exists';
  }
  const payload = { messageId, conversationId: message.conversation_id, request: queued.requests };
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES(${AI_TRANSCRIBE_JOB}, ${accountId}::uuid, ${JSON.stringify(payload)}::jsonb,
      ${`ai-transcribe:${messageId}:${queued.requests}`}, ${TRANSCRIBE_MAX_ATTEMPTS}) ON CONFLICT (dedupe_key) DO NOTHING`;
  return 'queued';
}

/**
 * The inbound 'ai_transcribe' stage: queues a new voice note when the workspace has transcripts on; true when it did. It
 * never throws (a transcript is an extra, and a throw would leave the inbound stage unclear): a failure is logged by code.
 */
export async function enqueueTranscriptionForInbound(accountId: string, messageId: string): Promise<boolean> {
  try {
    if (!transcribeOffered()) return false;
    if (!await withTenant({ accountId, role: 'owner' }, (tx) => transcriptsAvailable(tx, accountId), getWorkerPrisma())) return false;
    return await enqueueTranscription({ accountId, messageId, requestedBy: null }) === 'queued';
  } catch (error) {
    logAiEvent({ feature: 'transcribe', reason: 'enqueue_failed', accountId, error });
    return false;
  }
}

/**
 * The inbound 'voice_followup' stage (v1.5-b): queues the transcript and, in the same transaction, the job that lets the
 * keyword rules and the AI answer it. True when the follow-up will decide this note; false leaves it as an unreadable one:
 * transcripts are off, there is no audio, a person already has the chat, or its bot is paused (no bot would answer). The follow-up runs as soon
 * as the transcript is finished, and at the deadline in any case. Never throws; a failure is logged by code.
 */
export async function enqueueVoiceFollowUp(input: VoiceFollowUpPayload & { accountId: string }): Promise<boolean> {
  const { accountId, ...payload } = input;
  const { conversationId, messageId } = payload;
  try {
    if (!transcribeOffered()) return false;
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      if (!await transcriptsAvailable(tx, accountId)) return false;
      const [chat] = await tx.$queryRaw<{ assigned: boolean; bot_paused: boolean; bot_paused_until: Date | null }[]>`
        SELECT assigned_agent_id IS NOT NULL AS assigned, bot_paused, bot_paused_until FROM conversations
        WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
      if (chat?.assigned || pauseActive(chat)) return false;
      const queued = await enqueueTranscriptionTx(tx, { accountId, messageId, requestedBy: null });
      if (queued !== 'queued' && queued !== 'exists') return false;
      // The lock serialises this with finishTranscript, so a transcript finishing right now is never missed.
      const [transcript] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM message_transcripts
        WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid FOR UPDATE`;
      const waitMs = transcript?.status === 'pending' ? VOICE_DEADLINE_MS : 0;
      await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts, run_at, lane_key)
        VALUES(${VOICE_FOLLOWUP_JOB}, ${accountId}::uuid, ${JSON.stringify(payload)}::jsonb, ${voiceFollowUpKey(messageId)},
          ${VOICE_FOLLOWUP_MAX_ATTEMPTS}, now() + make_interval(secs => ${waitMs / 1000}::int), ${conversationLaneKey(conversationId)})
        ON CONFLICT (dedupe_key) DO NOTHING`;
      return true;
    }, getWorkerPrisma());
  } catch (error) {
    logAiEvent({ feature: 'transcribe', reason: 'voice_followup_enqueue_failed', accountId, error });
    return false;
  }
}
