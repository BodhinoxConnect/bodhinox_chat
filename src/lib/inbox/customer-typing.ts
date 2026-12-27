// The customer sees "typing" while a member writes a reply (A02, 209), behind INBOX_CUSTOMER_TYPING_ENABLED. Nothing is
// queued and nothing is tried again: a late "typing" is wrong. Every refusal and failure is silent, for the browser too.
// WhatsApp's request also marks the customer's messages as read, so it is made only where the workspace sends read
// receipts (READ_RECEIPTS_ENABLED and its own setting). Instagram has an action of its own.
import { isSuspended } from '@/lib/billing/suspension';
import { loadInstagramTarget, sendInstagramTypingOn } from '@/lib/channels/sender';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { checkRateLimit } from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected } from '@/lib/whatsapp/numbers';
import { readReceiptsEnabled } from '@/lib/whatsapp/read-receipts';
import { getSessionWindow } from './session';
import { conversationVisible } from './visibility-sql';

/** One call per chat, whoever writes. The browser asks every 20 seconds; a little less here, so its next one is not refused. */
const TYPING_LIMIT = { limit: 1, windowMs: 18_000 };

interface Chat {
  channel: string | null; whatsapp_config_id: string | null; blocked_at: Date | null; receipts: boolean;
  wamid: string | null; last_at: Date | null; from_phone_app: boolean | null;
}

/** 'not_found': no such chat for this member. 'skipped': allowed to be asked, but nothing was shown. */
export async function showCustomerTyping(member: TenantContext, conversationId: string): Promise<'not_found' | 'skipped' | 'shown'> {
  const { accountId } = member;
  const chat = await withTenant(member, async (tx) => {
    const [row] = await tx.$queryRaw<Chat[]>`SELECT c.channel, c.whatsapp_config_id::text AS whatsapp_config_id, ct.blocked_at,
        EXISTS (SELECT 1 FROM workspace_inbox_settings s WHERE s.account_id=c.account_id AND s.send_read_receipts) AS receipts,
        m.message_id AS wamid, m.created_at AS last_at, m.coexistence_origin IS NOT NULL AS from_phone_app
      FROM conversations c
      JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      LEFT JOIN LATERAL (SELECT x.message_id, x.created_at, x.coexistence_origin FROM messages x
        WHERE x.account_id=c.account_id AND x.conversation_id=c.id AND x.sender_type='customer'
        ORDER BY x.created_at DESC, x.arrival_sequence DESC LIMIT 1) m ON true
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND ${conversationVisible('c')}`;
    return row ? { ...row, refused: (await manualReplyBlockIn(tx, accountId)) !== null } : null;
  });
  if (!chat) return 'not_found';
  if (chat.refused || chat.blocked_at || !chat.last_at || !getSessionWindow(chat.last_at.toISOString(), Date.now()).active) return 'skipped';
  try {
    if (chat.channel === 'instagram') return await onInstagram(accountId, conversationId);
    if (chat.channel === 'webchat' || chat.channel === 'messenger' || !readReceiptsEnabled() || !chat.receipts || !chat.wamid || chat.from_phone_app) return 'skipped';
    return await onWhatsApp(accountId, conversationId, chat.whatsapp_config_id, chat.wamid);
  } catch {
    return 'skipped';
  }
}

const oncePerChat = async (accountId: string, conversationId: string) =>
  (await checkRateLimit(`customerTyping:${accountId}:${conversationId}`, TYPING_LIMIT)).success;

async function onWhatsApp(accountId: string, conversationId: string, configId: string | null, wamid: string) {
  const number = await withTenant({ accountId, role: 'owner' }, async (tx) =>
    (await isSuspended(tx, accountId)) ? null : getNumberConfig(tx, accountId, configId), getWorkerPrisma());
  if (!number || isNumberDisconnected(number) || !number.phone_number_id || !number.access_token) return 'skipped';
  const accessToken = decrypt(number.access_token);
  if (!await oncePerChat(accountId, conversationId)) return 'skipped';
  await sendTypingIndicator({ phoneNumberId: number.phone_number_id, accessToken, messageId: wamid });
  return 'shown';
}

async function onInstagram(accountId: string, conversationId: string) {
  const target = await withTenant({ accountId, role: 'owner' }, async (tx) =>
    (await isSuspended(tx, accountId)) ? null : loadInstagramTarget(tx, accountId, conversationId), getWorkerPrisma());
  if (!target || !await oncePerChat(accountId, conversationId)) return 'skipped';
  // 'automated': only the plain 24 hours, never Instagram's longer window for a person's answer.
  return await sendInstagramTypingOn(target, { sender: 'automated', now: new Date() }) ? 'shown' : 'skipped';
}
