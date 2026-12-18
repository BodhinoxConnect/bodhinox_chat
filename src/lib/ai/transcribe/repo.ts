// message_transcripts reads and writes. Members read through a conversation they can see (agent visibility and channel
// access), in their own transaction; only the worker role writes. A finished job only ever UPDATEs: when the message was
// deleted meanwhile there is no row, and the text is dropped.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible, messageNotHidden } from '@/lib/inbox/visibility-sql';
import type { AssistMember } from '../assist/assist';
import { aiDeploymentEnabled } from '../gate';
import { readAiSettings } from '../settings';
import { voiceRepliesEnabled } from '../voice-flag';
import { voiceTranscriptsEnabled } from './flag';
import { STALE_PENDING_MINUTES, VOICE_FOLLOWUP_JOB, voiceFollowUpKey } from './job-contract';
import { transcribeConfigured } from './runtime';

export type TranscriptStatus = 'pending' | 'ready' | 'empty' | 'failed';
export interface TranscriptView {
  message_id: string;
  status: TranscriptStatus;
  text: string | null;
  language: string | null;
  error_code: string | null;
}

/** Everything but the workspace switch: the environment switch, the AI kill switch and a configured provider. */
export const transcribeOffered = (): boolean => voiceTranscriptsEnabled() && aiDeploymentEnabled() && transcribeConfigured();

/** Whether new transcripts may be made for this workspace now. Inside the caller's tenant transaction. */
export async function transcriptsAvailable(tx: TenantTransaction, accountId: string): Promise<boolean> {
  return transcribeOffered() && (await readAiSettings(tx, accountId)).transcripts_enabled;
}

/** The chat's transcripts, newest 500; empty for a chat that does not exist or is not the member's to see. */
export async function listConversationTranscripts(tx: TenantTransaction, accountId: string, conversationId: string): Promise<TranscriptView[]> {
  const rows = await tx.$queryRaw<(TranscriptView & { stale: boolean })[]>`
    SELECT tr.message_id::text AS message_id, tr.status, tr.text, tr.language, tr.error_code,
      (tr.status='pending' AND tr.updated_at < now() - make_interval(mins => ${STALE_PENDING_MINUTES}::int)) AS stale
    FROM conversations c
    JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
    JOIN message_transcripts tr ON tr.account_id=m.account_id AND tr.message_id=m.id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND ${conversationVisible('c')} AND ${messageNotHidden('m')}
    ORDER BY m.created_at DESC, m.id DESC LIMIT 500`;
  // A stuck row reads as failed, so staff can ask again.
  return rows.map(({ stale, ...row }) => (stale ? { ...row, status: 'failed', error_code: 'timeout' } : row));
}

/** The written text of one voice note in a chat the member can see; null when there is none. */
export async function readVisibleTranscript(member: AssistMember, conversationId: string, messageId: string): Promise<string | null> {
  const rows = await withTenant(member, (tx) => tx.$queryRaw<{ text: string }[]>`
    SELECT tr.text FROM message_transcripts tr
    JOIN messages m ON m.account_id=tr.account_id AND m.id=tr.message_id
    JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE tr.account_id=${member.accountId}::uuid AND tr.message_id=${messageId}::uuid AND tr.status='ready'
      AND c.id=${conversationId}::uuid AND ${conversationVisible('c')} AND ${messageNotHidden('m')}`);
  return rows[0]?.text ?? null;
}

/** Whether the message is in a chat this member can see. Inside the member's tenant transaction. */
export async function messageIsVisible(tx: TenantTransaction, accountId: string, messageId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND ${conversationVisible('c')} AND ${messageNotHidden('m')}`;
  return rows.length > 0;
}

export type TranscriptOutcome =
  | { status: 'failed'; errorCode: string }
  | { status: 'ready' | 'empty'; text: string; language: string | null; provider: string; model: string; durationSeconds: number | null };

/**
 * Stores the result of request `request` while the row still waits for it; false when it no longer does. A waiting voice
 * follow-up (v1.5-b) then runs at once, whatever the result.
 */
export async function finishTranscript(accountId: string, messageId: string, request: number, outcome: TranscriptOutcome): Promise<boolean> {
  const ok = outcome.status === 'failed' ? null : outcome;
  const language = ok?.language && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(ok.language) ? ok.language : null;
  const updated = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$executeRaw`
    UPDATE message_transcripts SET status=${outcome.status}, text=${ok?.status === 'ready' ? ok.text : null}, language=${language},
      error_code=${outcome.status === 'failed' ? outcome.errorCode : null}, provider=${ok?.provider ?? null}, model=${ok?.model ?? null},
      duration_seconds=${ok?.durationSeconds ?? null}::int, updated_at=now()
    WHERE account_id=${accountId}::uuid AND message_id=${messageId}::uuid AND status='pending' AND requests=${request}::int`;
    if (rows > 0 && voiceRepliesEnabled()) await tx.$executeRaw`UPDATE jobs SET run_at=now(), updated_at=now()
      WHERE tenant_id=${accountId}::uuid AND dedupe_key=${voiceFollowUpKey(messageId)} AND type=${VOICE_FOLLOWUP_JOB}
        AND status='pending' AND attempts=0 AND run_at > now()`;
    return rows;
  }, getWorkerPrisma());
  return updated > 0;
}
