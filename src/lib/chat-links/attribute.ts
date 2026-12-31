// Which tracked link brought a message (worker), and the inbox badge that says so (app).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { ConversationNotFoundError } from '@/lib/meta-ads/conversation-referral';
import { parseChatLinkRef } from './ref';
import { isUuid } from './store';

export interface ChatLinkMatch { linkId: string; tagId: string | null; /** The conversation's contact now; null when the conversation is gone. */ contactId: string | null }

/**
 * Stores the link named in a customer's message, once per message. The code is looked up in this workspace only, so
 * another workspace's code never matches, nor does the code of a web link (backlog 299), which brings no chats; an archived
 * link still does (its posters are still out there). The contact is
 * the conversation's current one, so a merge after the message was queued is followed. Returns the match on a
 * redelivery too: the caller's stage checkpoint is what keeps the tag to one.
 */
export async function attributeChatLink(input: {
  accountId: string; conversationId: string; messageId: string; text: string;
}): Promise<ChatLinkMatch | null> {
  const code = parseChatLinkRef(input.text);
  if (!code) return null;
  const { accountId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [link] = await tx.$queryRaw<{ id: string; tag_id: string | null }[]>`
      SELECT l.id::text AS id, t.id::text AS tag_id FROM chat_links l
      LEFT JOIN tags t ON t.account_id=l.account_id AND t.id=l.tag_id AND t.archived_at IS NULL
      WHERE l.account_id=${accountId}::uuid AND l.code=${code} AND l.web_url IS NULL`;
    if (!link) return null;
    await tx.$executeRaw`INSERT INTO chat_link_attributions(account_id,link_id,contact_id,conversation_id,message_id)
      SELECT v.account_id, ${link.id}::uuid, v.contact_id, v.id, ${input.messageId}::uuid FROM conversations v
      WHERE v.account_id=${accountId}::uuid AND v.id=${input.conversationId}::uuid AND v.contact_id IS NOT NULL
      ON CONFLICT (account_id, message_id) DO NOTHING`;
    const [conversation] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id::text AS contact_id FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${input.conversationId}::uuid`;
    return { linkId: link.id, tagId: link.tag_id, contactId: conversation?.contact_id ?? null };
  }, getWorkerPrisma());
}

/**
 * The newest tracked link a conversation came from, or null. Throws ConversationNotFoundError when the conversation is
 * not visible to the caller (another workspace, agent visibility or per-channel team access).
 */
export async function conversationChatSource(ctx: TenantContext, conversationId: string): Promise<{ name: string; createdAt: string } | null> {
  if (!isUuid(conversationId)) throw new ConversationNotFoundError();
  return withTenant(ctx, async (tx) => {
    const visible = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM conversations WHERE account_id=${ctx.accountId}::uuid AND id=${conversationId}::uuid
        AND ${conversationVisible('conversations')}`;
    if (!visible[0]) throw new ConversationNotFoundError();
    const [row] = await tx.$queryRaw<{ name: string; created_at: Date }[]>`
      SELECT l.name, a.created_at FROM chat_link_attributions a JOIN chat_links l ON l.account_id=a.account_id AND l.id=a.link_id
      WHERE a.account_id=${ctx.accountId}::uuid AND a.conversation_id=${conversationId}::uuid
      ORDER BY a.created_at DESC, a.id DESC LIMIT 1`;
    return row ? { name: row.name, createdAt: row.created_at.toISOString() } : null;
  });
}
