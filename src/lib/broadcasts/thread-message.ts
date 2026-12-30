// Records a WhatsApp broadcast send in the contact's Inbox thread.
//
// Called by deliverBroadcast only after Meta accepted the template (a message
// id is known). The conversation is found the way inbound ingest finds it
// (process-webhook findOrCreateConversation: account, contact, the number's
// whatsapp_config_id, oldest first; else adopt the contact's unnumbered
// WhatsApp thread), so a later reply lands in the same conversation. A contact
// with no thread on that number gets one created closed: it stays out of the
// open Inbox and unread counts, and ingest reopens it when the customer
// replies. The message insert is ON CONFLICT(conversation_id,message_id) DO
// NOTHING, so a retried or replayed pass never adds a second bubble.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { broadcastMessagePayload } from './message-origin';
import { campaignReplyRoutingEnabled } from './reply-routing-flag';

export interface BroadcastThreadMessage {
  accountId: string;
  broadcastId: string;
  broadcastName: string | null;
  contactId: string;
  /** The number the campaign sent from (whatsapp_config.id). */
  whatsappConfigId: string;
  /** Meta's message id (wamid); status webhooks find the row by it. */
  messageId: string;
  templateName: string;
  /** The substituted template body; null when there is no local template copy. */
  contentText: string | null;
  /** The header media the send used (same value the automation path stores). */
  mediaUrl: string | null;
  /** 'marketing_api' when it went through Meta's Marketing Messages endpoint (v1.4-e). */
  sendRoute?: 'marketing_api' | null;
}

/** True when a new message row was stored; false when it already existed. Throws on a database error. */
export async function recordBroadcastThreadMessage(m: BroadcastThreadMessage): Promise<boolean> {
  return withTenant({ accountId: m.accountId, role: 'owner' }, async (tx) => {
    const conversationId = await conversationFor(tx, m);
    if (!conversationId) return false;
    // Backlog 71, "keep chats down until they reply": the message is stored, the chat's place, preview and time stay.
    const quiet = campaignReplyRoutingEnabled() && (await tx.$queryRaw<{ quiet: boolean }[]>`SELECT quiet_until_reply AS quiet
      FROM broadcasts WHERE account_id=${m.accountId}::uuid AND id=${m.broadcastId}::uuid`)[0]?.quiet === true;
    const payload = JSON.stringify(broadcastMessagePayload(m.broadcastId, m.broadcastName, quiet));
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,
        content_type,content_text,template_name,media_url,interactive_payload,message_id,status,send_route)
      VALUES(${m.accountId}::uuid,${conversationId}::uuid,'bot','template',${m.contentText},${m.templateName},
        ${m.mediaUrl},${payload}::jsonb,${m.messageId},'sent',${m.sendRoute ?? null})
      ON CONFLICT(conversation_id,message_id) DO NOTHING RETURNING id::text`;
    if (!inserted.length) return false;
    if (quiet) return true;
    // Preview and ordering only, as automation sends do: status and unread_count are left alone,
    // so a closed thread stays closed until the customer writes.
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${m.contentText ?? `[template:${m.templateName}]`},
        last_message_at=now(), updated_at=now()
      WHERE account_id=${m.accountId}::uuid AND id=${conversationId}::uuid`;
    return true;
  }, getWorkerPrisma());
}

/**
 * The contact's WhatsApp thread on the number: found, adopted (unnumbered) or created closed.
 * Also used for WhatsApp Business app history and echoes (src/lib/whatsapp/coexistence-webhooks.ts).
 */
export async function conversationFor(tx: TenantTransaction, m: Pick<BroadcastThreadMessage, 'accountId' | 'contactId' | 'whatsappConfigId'>): Promise<string | null> {
  const find = () => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM conversations
    WHERE account_id=${m.accountId}::uuid AND contact_id=${m.contactId}::uuid AND whatsapp_config_id=${m.whatsappConfigId}::uuid
    ORDER BY created_at ASC LIMIT 1`;
  const [found] = await find();
  if (found) return found.id;
  // The contact's unnumbered WhatsApp thread is theirs: the number adopts it, as inbound does.
  const [adopted] = await tx.$queryRaw<{ id: string }[]>`UPDATE conversations SET whatsapp_config_id=${m.whatsappConfigId}::uuid
    WHERE account_id=${m.accountId}::uuid AND id=(SELECT id FROM conversations
      WHERE account_id=${m.accountId}::uuid AND contact_id=${m.contactId}::uuid AND channel='whatsapp' AND whatsapp_config_id IS NULL
      ORDER BY created_at ASC LIMIT 1)
    RETURNING id::text`;
  if (adopted) return adopted.id;
  // Same audit owner as an inbound-created thread (the number's owner). A concurrent create
  // (inbound or another pass) wins the unique index; the row it made is used instead.
  const [created] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,channel,status)
    SELECT ${m.accountId}::uuid, w.user_id, ${m.contactId}::uuid, w.id, 'whatsapp', 'closed' FROM whatsapp_config w
    WHERE w.account_id=${m.accountId}::uuid AND w.id=${m.whatsappConfigId}::uuid
    ON CONFLICT DO NOTHING RETURNING id::text`;
  if (created) return created.id;
  const [raced] = await find();
  return raced?.id ?? null;
}
