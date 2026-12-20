// The voice notes the AI reply may read (v1.5-b). Worker role, an explicit account_id in every query, deleted messages left
// out. Nothing here sends or logs.
import { Prisma } from '@prisma/client'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'

export interface ReadyTranscript {
  text: string
  /** When the note was handed to the bots (markForAiReply); null when it was not. */
  claimedAt: Date | null
}

/**
 * The provider id of the newest voice note handed to the bots (markForAiReply), when it is newer than the message `newerThanMetaId` (null:
 * any) and no team member wrote after it; otherwise null. A pending, unreadable or unclaimed note never counts.
 */
export async function newestVoiceForAi(accountId: string, conversationId: string, newerThanMetaId: string | null): Promise<string | null> {
  const newer = newerThanMetaId === null ? Prisma.empty : Prisma.sql`AND (m.created_at,m.arrival_sequence) > (
      SELECT t.created_at,t.arrival_sequence FROM messages t
      WHERE t.account_id=${accountId}::uuid AND t.conversation_id=${conversationId}::uuid AND t.message_id=${newerThanMetaId} LIMIT 1)`
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ message_id: string | null }[]>`
    SELECT m.message_id FROM messages m
    JOIN message_transcripts tr ON tr.account_id=m.account_id AND tr.message_id=m.id AND tr.status='ready' AND tr.for_ai_reply
    WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid
      AND m.sender_type='customer' AND m.content_type='audio' AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL
      ${newer}
      AND NOT EXISTS(SELECT 1 FROM messages s WHERE s.account_id=m.account_id AND s.conversation_id=m.conversation_id
        AND s.sender_type='agent' AND s.content_type<>'system' AND (s.created_at,s.arrival_sequence) > (m.created_at,m.arrival_sequence))
    ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT 1`, getWorkerPrisma())
  return rows[0]?.message_id ?? null
}

/** The written text of these messages (messages.id), without those that are not ready or were deleted. */
export async function readyTranscripts(accountId: string, messageIds: readonly string[]): Promise<Map<string, ReadyTranscript>> {
  if (!messageIds.length) return new Map()
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string; text: string; claimed_at: Date | null }[]>`
    SELECT tr.message_id::text AS id, tr.text, CASE WHEN tr.for_ai_reply THEN tr.updated_at END AS claimed_at
    FROM message_transcripts tr JOIN messages m ON m.account_id=tr.account_id AND m.id=tr.message_id
    WHERE tr.account_id=${accountId}::uuid AND tr.message_id=ANY(${[...messageIds]}::uuid[]) AND tr.status='ready'
      AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL`, getWorkerPrisma())
  return new Map(rows.map((r) => [r.id, { text: r.text, claimedAt: r.claimed_at }]))
}

/**
 * A ready voice note now counts as a customer message the AI can read. updated_at, its place in the history, keeps the time of the
 * first call; `answered`: a flow or automation took it already, so it keeps its own time and stands before that answer.
 */
export async function markForAiReply(accountId: string, messageId: string, { answered = false } = {}): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE message_transcripts SET for_ai_reply=true, updated_at=CASE WHEN ${answered}::boolean THEN updated_at ELSE now() END
    WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND status='ready' AND NOT for_ai_reply`, getWorkerPrisma())
}
