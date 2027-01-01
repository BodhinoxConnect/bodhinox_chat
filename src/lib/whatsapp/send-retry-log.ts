// The automatic-retry log for rate-limited WhatsApp sends (Batch D, table send_retry_log).
//
// Written by the worker only, best-effort: a failed write is reported with ids-free fields and never
// changes a send outcome (the retry bound is enforced in memory, not by this log). Rows carry ids, the
// attempt number, the outcome and a machine reason code: never a phone number, text or provider message.
// Members read it through two server routes (campaign summary, conversation message info); every query
// runs in withTenant with an explicit account_id filter, and the inbox read also applies the member's
// conversation visibility.
import { Prisma } from '@prisma/client';
import { campaignIdUsableSql } from '@/lib/analytics/usable-channels';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';

export type SendRetrySource = 'campaign' | 'flow' | 'scheduled_reply';
export type SendRetryOutcome = 'retrying' | 'sent' | 'gave_up' | 'stopped';

export interface SendRetryEvent {
  accountId: string;
  source: SendRetrySource;
  /** 1-based retry number; 'next' (campaigns) counts this recipient's earlier 'retrying' rows. */
  attempt: number | 'next';
  outcome: SendRetryOutcome;
  /** Machine reason: meta_<code>, outcome_uncertain, refused, opted_out, window_closed ... */
  reasonCode: string;
  broadcastId?: string | null;
  recipientId?: string | null;
  conversationId?: string | null;
  messageRowId?: string | null;
  providerMessageId?: string | null;
}

const MAX_ATTEMPT = 100;

/** Record one retry event. Never throws. */
export async function recordSendRetry(event: SendRetryEvent): Promise<void> {
  try {
    const providerId = event.providerMessageId && event.providerMessageId.length <= 512 ? event.providerMessageId : null;
    const explicit = event.attempt === 'next' ? null : Math.min(MAX_ATTEMPT, Math.max(1, Math.trunc(event.attempt)));
    await withTenant({ accountId: event.accountId, role: 'owner' }, (tx) => tx.$executeRaw`
      INSERT INTO send_retry_log(account_id, source, broadcast_id, recipient_id, conversation_id, message_id,
        provider_message_id, attempt, outcome, reason_code)
      VALUES (${event.accountId}::uuid, ${event.source}, ${event.broadcastId ?? null}::uuid, ${event.recipientId ?? null}::uuid,
        ${event.conversationId ?? null}::uuid, ${event.messageRowId ?? null}::uuid, ${providerId},
        COALESCE(${explicit}::smallint, LEAST(${MAX_ATTEMPT}, 1 + (SELECT count(*) FROM send_retry_log
          WHERE account_id=${event.accountId}::uuid AND broadcast_id=${event.broadcastId ?? null}::uuid AND recipient_id=${event.recipientId ?? null}::uuid AND outcome='retrying'))::smallint),
        ${event.outcome}, ${event.reasonCode})`, getWorkerPrisma());
  } catch {
    console.error('[send-retry] log write failed', { source: event.source, outcome: event.outcome });
  }
}

/**
 * Campaign summary: recipients that hit a rate limit, and how many of them were sent in the end.
 * Null when the campaign is not in the caller's workspace.
 */
export async function campaignRetrySummary(ctx: TenantContext, broadcastId: string): Promise<{ retried: number; recovered: number } | null> {
  const [row] = await withTenant(ctx, (tx) => tx.$queryRaw<{ found: boolean; retried: number; recovered: number }[]>`
    SELECT ${campaignIdUsableSql(ctx.accountId, Prisma.sql`${broadcastId}::uuid`)} AS found,
      count(DISTINCT l.recipient_id)::int AS retried,
      count(DISTINCT l.recipient_id) FILTER (WHERE r.status IN ('sent','delivered','read','replied'))::int AS recovered
    FROM send_retry_log l
    JOIN broadcast_recipients r ON r.account_id=l.account_id AND r.id=l.recipient_id
    WHERE l.account_id=${ctx.accountId}::uuid AND l.broadcast_id=${broadcastId}::uuid AND l.source='campaign'`);
  if (!row?.found) return null;
  return { retried: row.retried, recovered: row.recovered };
}

export interface ConversationSendRetry {
  message_id: string | null;
  provider_message_id: string | null;
  attempts: number;
  outcome: Exclude<SendRetryOutcome, 'retrying'>;
  reason_code: string;
}

/** Final retry outcomes in a conversation the member can see, newest first (at most 200). */
export async function listConversationSendRetries(ctx: TenantContext, conversationId: string): Promise<ConversationSendRetry[]> {
  return withTenant(ctx, (tx) => tx.$queryRaw<ConversationSendRetry[]>`
    SELECT l.message_id::text AS message_id, l.provider_message_id, l.attempt::int AS attempts, l.outcome, l.reason_code
    FROM send_retry_log l
    WHERE l.account_id=${ctx.accountId}::uuid AND l.conversation_id=${conversationId}::uuid
      AND l.outcome IN ('sent','gave_up','stopped')
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.account_id=${ctx.accountId}::uuid AND c.id=${conversationId}::uuid
        AND ${conversationVisible('c')})
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT 200`);
}
