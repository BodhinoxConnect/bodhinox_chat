// Queues a voice note for writing out. The 'pending' row and its job are written in one worker transaction, so either both
// exist or neither, before anything is acknowledged. One job per message and request (dedupe key); no provider call here.

import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { logAiEvent } from '../log';
import { AI_TRANSCRIBE_JOB, MAX_TRANSCRIBE_REQUESTS, STALE_PENDING_MINUTES, TRANSCRIBE_MAX_ATTEMPTS } from './job-contract';
import { transcribeOffered, transcriptsAvailable } from './repo';

export type EnqueueResult = 'queued' | 'exists' | 'not_audio' | 'limit';

/** A note that failed, or whose worker died. */
const RETRYABLE = Prisma.sql`(tr.status='failed' OR (tr.status='pending' AND tr.updated_at < now() - make_interval(mins => ${STALE_PENDING_MINUTES}::int)))`;

/**
 * `requestedBy` null: when the message arrived, at most once ever. A member's request also restarts a note that failed or
 * got stuck, up to MAX_TRANSCRIBE_REQUESTS times. The caller checks availability and what the member may see.
 */
export async function enqueueTranscription(input: { accountId: string; messageId: string; requestedBy: string | null }): Promise<EnqueueResult> {
  const { accountId, messageId, requestedBy } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx): Promise<EnqueueResult> => {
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
  }, getWorkerPrisma());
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
