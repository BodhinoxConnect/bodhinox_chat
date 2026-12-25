// v3.0-a: queues the AI summary note of a chat a member just resolved. Apart from resolve-summary.ts so the inbox
// routes do not load the AI code; the worker runs the job there.
import type { TenantTransaction } from '@/lib/db/tenant';

export const RESOLVE_SUMMARY_JOB = 'inbox.resolve_summary';
/** A shorter chat gets no summary: it is quicker to read than its summary. */
export const MIN_SUMMARY_MESSAGES = 6;
const MAX_ATTEMPTS = 3;

/**
 * Queues the summary in the resolve's own transaction, only for a closed chat with MIN_SUMMARY_MESSAGES messages or more.
 * One job per resolve: `cycle` is how often the chat was reopened, so a repeat in the same cycle queues nothing. The
 * payload holds ids only. Returns whether it queued one.
 */
export async function queueResolveSummary(tx: TenantTransaction, accountId: string, conversationId: string): Promise<boolean> {
  const queued = await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    SELECT ${RESOLVE_SUMMARY_JOB}, c.account_id, jsonb_build_object('conversationId', c.id::text, 'cycle', c.reopened_count),
      'resolve-summary:' || c.account_id || ':' || c.id || ':' || c.reopened_count, ${MAX_ATTEMPTS}::integer
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.status='closed'
      AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
        AND m.content_type <> 'system' OFFSET ${MIN_SUMMARY_MESSAGES - 1}::integer LIMIT 1)
    ON CONFLICT(dedupe_key) DO NOTHING`;
  return queued > 0;
}
