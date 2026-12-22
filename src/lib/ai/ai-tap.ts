// Is this tap an answer to a message the AI sent (v1.5-d)? Then the AI reads the label as if the customer had typed it,
// after the flows and automations had their turn. The tap id is no credential: it only lets a label the customer could
// have typed be read as text.
import type { DataClient } from '@/lib/data/types'
import { aiRichRepliesEnabled } from './rich-replies-flag'

/**
 * The ids of the buttons and rows the AI wrote itself (agent-assets.ts planRichReply), and of its order confirm button
 * (left-d, goods-order.ts goodsOrderTapId): text for flows like its other buttons; auto-reply.ts acts on it.
 */
const OWN_ID = /^ai:(?:[br]\d{1,2}|order:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d{1,15})$/
export const isOwnAiReplyId = (replyId: string | null): boolean => replyId !== null && OWN_ID.test(replyId)

/** False while AI_RICH_REPLIES_ENABLED is off. Throws when the messages cannot be read, so the job retries before anything is sent. */
export async function isAiTap(db: DataClient, input: { accountId: string; conversationId: string; messageId: string; interactiveReplyId: string | null }): Promise<boolean> {
  if (!aiRichRepliesEnabled() || !input.interactiveReplyId) return false
  if (isOwnAiReplyId(input.interactiveReplyId)) return true
  // A workflow button has its own action (quick-reply-actions.ts).
  if (input.interactiveReplyId.startsWith('qr_')) return false
  const read = async (id: string, columns: string) => {
    const { data, error } = await db.from('messages').select(columns)
      .eq('account_id', input.accountId).eq('conversation_id', input.conversationId).eq('id', id).maybeSingle()
    if (error) throw new Error('AI reply tap lookup failed')
    return data as { reply_to_message_id?: string | null; sender_type?: string; ai_generated?: boolean | null } | null
  }
  const parent = (await read(input.messageId, 'reply_to_message_id'))?.reply_to_message_id
  if (!parent) return false
  const sent = await read(parent, 'sender_type,ai_generated')
  return sent?.sender_type === 'bot' && sent.ai_generated === true
}
