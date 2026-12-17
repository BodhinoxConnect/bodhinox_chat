// spam-a: "Mark as spam" and "Not spam" on one WhatsApp chat (POST /api/inbox/spam), as the member, under RLS.
// The assignee is left alone, so "Not spam" gives the chat back as it was; a closed chat the customer wrote into while it
// was in Spam reopens, as it would have then. Nothing is deleted or replayed.
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';

export interface SpamState { spam: boolean; reason: string | null; /** "Not spam" opened the closed chat again. */ reopened?: true }

export async function setConversationSpam(
  tx: TenantTransaction, ctx: TenantContext, conversationId: string, mark: boolean,
): Promise<SpamState | 'not_found' | 'not_whatsapp'> {
  const [row] = await tx.$queryRaw<{ channel: string; status: string; spam_at: Date | null; spam_reason: string | null }[]>`
    SELECT channel,status,spam_at,spam_reason FROM conversations
    WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid AND ${conversationVisible('conversations')} FOR UPDATE`;
  if (!row) return 'not_found';
  if (row.channel !== 'whatsapp') return 'not_whatsapp';
  if (mark === (row.spam_at !== null)) return { spam: mark, reason: row.spam_reason };
  const reopened = !mark && row.status === 'closed' && await wroteWhileSpam(tx, ctx.accountId, conversationId, row.spam_reason);
  if (mark) {
    await tx.$executeRaw`UPDATE conversations SET spam_at=now(),spam_reason='manual',spam_cleared_at=NULL,unread_count=0,updated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid`;
    // A waiting flow must not write to this chat later.
    await tx.$executeRaw`UPDATE flow_runs SET status='cancelled',ended_at=now(),end_reason='marked_spam',wait_until=NULL
      WHERE account_id=${ctx.accountId}::uuid AND conversation_id=${conversationId}::uuid AND status='active'`;
  } else {
    // spam_cleared_at keeps the rules from moving it again.
    await tx.$executeRaw`UPDATE conversations SET spam_at=NULL,spam_reason=NULL,spam_cleared_at=now(),
      status=CASE WHEN ${reopened} THEN 'open' ELSE status END,updated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid`;
  }
  const action = mark ? 'conversation.spam_marked' : 'conversation.spam_cleared';
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,${action},${conversationId},${JSON.stringify(mark ? {} : { reason: row.spam_reason })}::jsonb)`;
  return { spam: mark, reason: mark ? 'manual' : null, ...(reopened ? { reopened: true as const } : {}) };
}

/**
 * Whether a customer's message arrived with or after the move to Spam. A rule only ever moves a chat because of one.
 * After a person's mark, ingest sets last_message_at by our own clock; a message's created_at is the sender's time from
 * Meta, which is a little earlier, hence the margin.
 */
async function wroteWhileSpam(tx: TenantTransaction, accountId: string, conversationId: string, reason: string | null): Promise<boolean> {
  if (reason !== 'manual') return true;
  const [row] = await tx.$queryRaw<{ wrote: boolean }[]>`SELECT (c.last_message_at > c.spam_at AND EXISTS(SELECT 1 FROM messages m
      WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer'
        AND m.created_at > c.spam_at - interval '10 minutes')) IS TRUE AS wrote
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
  return row.wrote;
}
