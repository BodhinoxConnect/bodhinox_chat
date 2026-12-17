// spam-a: "Mark as spam" and "Not spam" on one WhatsApp chat (POST /api/inbox/spam), as the member, under RLS.
// Assignee and status are left alone, so "Not spam" gives the chat back as it was. Nothing is deleted or replayed.
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';

export interface SpamState { spam: boolean; reason: string | null }

export async function setConversationSpam(
  tx: TenantTransaction, ctx: TenantContext, conversationId: string, mark: boolean,
): Promise<SpamState | 'not_found' | 'not_whatsapp'> {
  const [row] = await tx.$queryRaw<{ channel: string; spam_at: Date | null; spam_reason: string | null }[]>`
    SELECT channel,spam_at,spam_reason FROM conversations
    WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid AND ${conversationVisible('conversations')} FOR UPDATE`;
  if (!row) return 'not_found';
  if (row.channel !== 'whatsapp') return 'not_whatsapp';
  if (mark === (row.spam_at !== null)) return { spam: mark, reason: row.spam_reason };
  if (mark) {
    await tx.$executeRaw`UPDATE conversations SET spam_at=now(),spam_reason='manual',spam_cleared_at=NULL,unread_count=0,updated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid`;
    // A waiting flow must not write to this chat later.
    await tx.$executeRaw`UPDATE flow_runs SET status='cancelled',ended_at=now(),end_reason='marked_spam',wait_until=NULL
      WHERE account_id=${ctx.accountId}::uuid AND conversation_id=${conversationId}::uuid AND status='active'`;
  } else {
    // spam_cleared_at keeps the rules from moving it again.
    await tx.$executeRaw`UPDATE conversations SET spam_at=NULL,spam_reason=NULL,spam_cleared_at=now(),updated_at=now()
      WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid`;
  }
  const action = mark ? 'conversation.spam_marked' : 'conversation.spam_cleared';
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,${action},${conversationId},${JSON.stringify(mark ? {} : { reason: row.spam_reason })}::jsonb)`;
  return { spam: mark, reason: mark ? 'manual' : null };
}
