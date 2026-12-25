// v1.5-i: the AI's reply in a website chat. Server only.
//
// No network call: the reply is stored as a 'sent' bot message and the visitor's next poll picks it up (as a team reply
// from the inbox composer, composer-send.ts). With no provider call there is nothing to re-send blindly, so no outbound
// intent is created. Each message is idempotent by (conversation_id, message_id), the unique index
// idx_messages_conversation_message_id: the key is 'ai:<inbound id>' for the reply, 'ai-hold:<inbound id>' for the
// holding message and handoffIntentKey(<inbound id>) for the hand-over, so a replayed job stores one row only.
// Every query runs in the workspace's tenant on the worker client. Nothing here logs content.
// left-e: a flow step's message is stored by lib/webchat/flow-send.ts.
import { Prisma } from '@prisma/client'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { cleanChatText, WEBCHAT_AI_DAILY_CAP_DEFAULT, WEBCHAT_AI_DAILY_CAP_MAX, WEBCHAT_AI_INPUT_MAX, WEBCHAT_AI_INPUT_TOTAL_MAX, WEBCHAT_FLOW_SESSION_MINUTES } from '@/lib/webchat/config'
import { latestUserMessage } from './query'
import type { ChatMessage } from './types'

/**
 * v1.5-i: a website chat turn the AI does not answer because of its size: the newest visitor turn is over
 * WEBCHAT_AI_INPUT_MAX, or every visitor turn since the last reply (all of them reach the prompt) is over
 * WEBCHAT_AI_INPUT_TOTAL_MAX together. Stops one AI credit paying for a burst of long messages ending in "hi".
 */
export function webchatInputTooLong(messages: ChatMessage[]): boolean {
  let total = 0
  for (let i = messages.length - 1; i >= 0 && messages[i].role === 'user'; i--) total += messages[i].content.length
  return latestUserMessage(messages).length > WEBCHAT_AI_INPUT_MAX || total > WEBCHAT_AI_INPUT_TOTAL_MAX
}

export type WebchatAiRefusalCode = 'invalid' | 'not_found' | 'widget_off' | 'stale'

/** A certain "not sent": nothing was stored. */
export class WebchatAiRefusal extends Error {
  constructor(readonly code: WebchatAiRefusalCode) {
    super(`Website chat AI reply refused: ${code}`)
    this.name = 'WebchatAiRefusal'
  }
}

/** The widget's daily cap: an integer 1..5000, else the default. */
export function webchatDailyCap(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,4}$/.test(value) ? Number(value) : NaN
  return Number.isInteger(n) && n >= 1 && n <= WEBCHAT_AI_DAILY_CAP_MAX ? n : WEBCHAT_AI_DAILY_CAP_DEFAULT
}

/**
 * The website chat's widget when the AI may answer there: the conversation is this workspace's web chat, its widget is
 * enabled, not deleted and has AI replies on. Null otherwise. The widget comes from the conversation row (written from
 * the resolved widget key at ingest), never from the browser.
 */
export async function webchatAiReady(accountId: string, conversationId: string): Promise<{ widgetId: string; dailyCap: number } | null> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ widget_id: string; serving: boolean; ai: boolean; cap: unknown }[]>`
    SELECT w.id::text AS widget_id, (w.enabled AND w.deleted_at IS NULL) AS serving,
      COALESCE(w.settings->'ai_replies' = 'true'::jsonb, false) AS ai, w.settings->'ai_daily_cap' AS cap
    FROM conversations c JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat'`, getWorkerPrisma())
  if (!row || !row.serving || !row.ai) return null
  return { widgetId: row.widget_id, dailyCap: webchatDailyCap(row.cap) }
}

export interface WebchatAiReplyInput {
  accountId: string
  conversationId: string
  contactId: string
  text: string
  /** The message's idempotency key (stored as messages.message_id). */
  key: string
  /** Chip titles the visitor can tap (already checked by planRichReply). */
  chips?: readonly string[]
  /** The AI's last ownership check; throwing stops the send. */
  beforeSend?: () => Promise<void>
  /** left-e: refuse ('stale') while a flow run is active on the chat, so the inbox AI never answers next to a flow. */
  refuseWhileFlowRuns?: boolean
}

/** left-e: a chat run (never an event run) is active on conversation `c`. */
const FLOW_RUN_ACTIVE = Prisma.sql`EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=c.account_id AND r.conversation_id=c.id
  AND r.status='active' AND r.run_kind <> 'event')`

/** left-e: whether a flow run is active on this conversation (the inbox AI then stands down). */
export async function webchatFlowRunActive(accountId: string, conversationId: string): Promise<boolean> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ active: boolean }[]>`
    SELECT ${FLOW_RUN_ACTIVE} AS active FROM conversations c
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`, getWorkerPrisma())
  return row?.active === true
}

/** Stores the AI's message in the visitor's chat: 'sent', or 'duplicate' when this key is already stored. */
export async function sendWebchatAiReply(input: WebchatAiReplyInput): Promise<'sent' | 'duplicate'> {
  const text = cleanChatText(input.text)
  if (!text) throw new WebchatAiRefusal('invalid')
  await input.beforeSend?.()
  const payload = input.chips?.length ? JSON.stringify({ wc: { chips: true }, chips: input.chips }) : null
  return withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => {
    // Under the conversation lock a team reply takes too (composer-send.ts pauses the AI in its own locked transaction),
    // so a reply stored there first is seen here and the AI never talks over a person. The widget's AI switch is read
    // again: switched off during generation, nothing is stored.
    const [conversation] = await tx.$queryRaw<{ serving: boolean; ai: boolean; owned: boolean; flow_active: boolean }[]>`
      SELECT (w.enabled AND w.deleted_at IS NULL) AS serving,
        COALESCE(w.settings->'ai_replies' = 'true'::jsonb, false) AS ai,
        (NOT c.bot_paused AND c.assigned_agent_id IS NULL AND NOT c.ai_autoreply_disabled) AS owned,
        ${input.refuseWhileFlowRuns ? FLOW_RUN_ACTIVE : Prisma.sql`false`} AS flow_active
      FROM conversations c JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id
      WHERE c.account_id=${input.accountId}::uuid AND c.id=${input.conversationId}::uuid AND c.channel='webchat'
        AND c.contact_id=${input.contactId}::uuid
      FOR UPDATE OF c`
    if (!conversation) throw new WebchatAiRefusal('not_found')
    if (!conversation.serving || !conversation.ai) throw new WebchatAiRefusal('widget_off')
    if (!conversation.owned || conversation.flow_active) throw new WebchatAiRefusal('stale')
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,
        content_type,content_text,status,sent_at,ai_generated,message_id,interactive_payload)
      VALUES(${input.accountId}::uuid,${input.conversationId}::uuid,'bot',NULL,'text',${text},'sent',now(),true,${input.key},
        ${payload}::jsonb)
      ON CONFLICT (conversation_id, message_id) DO NOTHING RETURNING id::text AS id`
    if (!inserted.length) return 'duplicate'
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${text}, last_message_at=now(), updated_at=now()
      WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`
    return 'sent'
  }, getWorkerPrisma())
}

/** left-e: when the visitor wrote the message before this one (ISO), or null when there is none. */
export async function webchatWroteBefore(accountId: string, conversationId: string, messageId: string): Promise<string | null> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ at: Date | null }[]>`
    SELECT max(m.created_at) AS at FROM messages m
    WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer' AND m.created_at <
      (SELECT i.created_at FROM messages i WHERE i.account_id=${accountId}::uuid AND i.conversation_id=${conversationId}::uuid AND i.message_id=${messageId})`,
  getWorkerPrisma())
  return row?.at?.toISOString() ?? null
}

/** Whether the visitor was active (wrote, or opened the chat) in the last WEBCHAT_FLOW_SESSION_MINUTES. Past that a flow sends nothing. */
export async function webchatSessionOpen(tx: TenantTransaction, accountId: string, conversationId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ open: boolean | null }[]>`SELECT GREATEST(
      (SELECT max(created_at) FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer'),
      (SELECT max(last_seen_at) FROM web_chat_sessions WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid)
    ) > now() - make_interval(mins => ${WEBCHAT_FLOW_SESSION_MINUTES}::int) AS open`
  return row?.open === true
}
