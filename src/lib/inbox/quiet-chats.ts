// Chats that a quiet Instagram message (A04, 224) keeps closed until a bot hands them over. Its own small file, because the
// assignment and hand-over code imports it; which messages are quiet is decided in inbox-rules.ts. It acts on the mark stored
// with the message, not on INBOX_RULES_ENABLED: a flow that waits while the switch is turned off still opens its chat. A
// workspace that never had a quiet message has no mark, so nothing changes for it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma } from '@prisma/client';

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { notifyHandoffUnassigned } from '@/lib/notifications/emit';

const turn = new AsyncLocalStorage<true>();
/** The bots' turn inside the job of a quiet message: that job alerts the team itself once the chat is open. */
export const inQuietTurn = <T>(work: () => Promise<T>): Promise<T> => turn.run(true, work);

const failed = (what: string, accountId: string, error: unknown) => console.error(`[inbox] ${what}`, { accountId, category: error instanceof Error ? error.name : 'Error', code: (error as { code?: string } | null)?.code });

/**
 * Opens a chat that a quiet message kept closed, once a flow, rule or the AI hands it over or assigns somebody. Any other
 * closed chat stays as it is: the customer's newest message must be the quiet one, and nobody reopened (and closed) the chat
 * after it. True when it opened one. Never throws: the assignment or hand-over it belongs to goes on.
 */
export async function openQuietChat(accountId: string, scope: { conversationId: string } | { contactId: string }): Promise<boolean> {
  try {
    const which = 'conversationId' in scope ? Prisma.sql`c.id=${scope.conversationId}::uuid` : Prisma.sql`c.contact_id=${scope.contactId}::uuid`;
    return await withTenant({ accountId, role: 'owner' }, async (tx) => await tx.$executeRaw`UPDATE conversations c
      SET status='open',unread_count=GREATEST(COALESCE(c.unread_count,0),1),updated_at=now()
      WHERE c.account_id=${accountId}::uuid AND ${which} AND c.channel='instagram' AND c.status='closed'
        AND (SELECT m.interactive_payload->'ig'->'quiet'='true'::jsonb AND (c.reopened_at IS NULL OR c.reopened_at<=m.created_at)
          FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer'
          ORDER BY m.created_at DESC,m.arrival_sequence DESC LIMIT 1)` > 0, getWorkerPrisma());
  } catch (error) {
    failed('quiet_chat_not_opened', accountId, error);
    return false;
  }
}

/**
 * For a hand-over that sets the chat to waiting itself: call it before that write, and what it answers after it. Outside the
 * quiet message's own job (a delay, a reply timeout) the team is told then, as for any chat handed over to nobody.
 */
export async function openForHandOff(accountId: string, conversationId: string): Promise<() => Promise<void>> {
  if (!await openQuietChat(accountId, { conversationId }) || turn.getStore()) return async () => {};
  const handoffAt = new Date().toISOString();
  return async () => {
    try {
      await withTenant({ accountId, role: 'owner' }, async (tx) => {
        const [chat] = await tx.$queryRaw<{ contact_id: string }[]>`SELECT contact_id::text AS contact_id FROM conversations
          WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND status<>'closed' AND assigned_agent_id IS NULL AND spam_at IS NULL`;
        if (chat) await notifyHandoffUnassigned(tx, { accountId, conversationId, contactId: chat.contact_id, handoffAt, reminder: false });
      }, getWorkerPrisma());
    } catch (error) {
      failed('quiet_chat_alert_failed', accountId, error);
    }
  };
}

/** Whether the chat of a quiet message is open once its bots had their turn; it then counts as unread, like any other. */
export async function quietChatOpened(accountId: string, conversationId: string): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => await tx.$executeRaw`UPDATE conversations
    SET unread_count=GREATEST(COALESCE(unread_count,0),1) WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND status<>'closed'` > 0, getWorkerPrisma());
}
