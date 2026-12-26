// Chats that a quiet Instagram message (A04, 224) keeps closed until a bot hands them over. Its own small file, because the
// assignment and hand-over code imports it; which messages are quiet is decided in inbox-rules.ts.
import { Prisma } from '@prisma/client';

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { inboxRulesEnabled } from './resolve-flags';

/**
 * Opens a chat that a quiet message kept closed, once a flow, rule or the AI hands it over or assigns somebody. Any other
 * closed chat stays as it is: the customer's newest message must be the quiet one. True when it opened one.
 */
export async function openQuietChat(accountId: string, scope: { conversationId: string } | { contactId: string }): Promise<boolean> {
  if (!inboxRulesEnabled()) return false;
  const which = 'conversationId' in scope ? Prisma.sql`c.id=${scope.conversationId}::uuid` : Prisma.sql`c.contact_id=${scope.contactId}::uuid`;
  return withTenant({ accountId, role: 'owner' }, async (tx) => await tx.$executeRaw`UPDATE conversations c
    SET status='open',unread_count=GREATEST(COALESCE(c.unread_count,0),1),updated_at=now()
    WHERE c.account_id=${accountId}::uuid AND ${which} AND c.channel='instagram' AND c.status='closed'
      AND (SELECT m.interactive_payload->'ig'->'quiet' FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
        AND m.sender_type='customer' ORDER BY m.created_at DESC,m.arrival_sequence DESC LIMIT 1)='true'::jsonb` > 0, getWorkerPrisma());
}

/** Whether the chat of a quiet message is open once its bots had their turn; it then counts as unread, like any other. */
export async function quietChatOpened(accountId: string, conversationId: string): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => await tx.$executeRaw`UPDATE conversations
    SET unread_count=GREATEST(COALESCE(unread_count,0),1) WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND status<>'closed'` > 0, getWorkerPrisma());
}
