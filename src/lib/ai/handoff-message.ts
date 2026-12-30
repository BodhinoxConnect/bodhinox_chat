// The message an AI agent sends before it hands a chat to a person (v1.5-c), at most once per customer message.
//
// It goes out through one outbound intent keyed by that message, so the burst job, its retries and a replayed job
// never send it twice. An unclear result is kept for review ("Needs review") and never sent again. A check that
// refuses before the provider call leaves a 'failed' intent or none: nothing was sent. Logs carry reason codes only.

import { engineSendText } from '@/lib/flows/meta-send'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch'
import { INSTAGRAM_MESSAGE_MAX_BYTES, utf8Bytes, type HandoffFallbackRules } from './handoff-options'
import { resolveHoldingMessage } from './holding-message'
import type { PreparedInstagramAiReply } from './instagram-send'
import type { PreparedMessengerAiReply } from './messenger-send'
import { logAiEvent } from './log'

export const handoffIntentKey = (inboundMessageId: string): string => `ai-handoff:${inboundMessageId}`

/** uncertain: the customer may have it, so it counts as sent for what happens next. */
export type HandoffMessageResult = 'sent' | 'uncertain' | 'not_sent'

/**
 * Never throws. `instagramSend` is the Instagram sender for an Instagram chat, else null; `messengerSend` (v2.3-g) the same for Messenger. `webchat` (v1.5-i): a website
 * chat, stored by the website chat sender keyed by handoffIntentKey (no provider call, so no outbound intent).
 */
export async function sendHandoffMessageOnce(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  /** Meta's id of the customer message. Without one nothing is sent: "once" could not be kept. */
  inboundMessageId: string | null | undefined
  rules: HandoffFallbackRules
  instagramSend: Pick<typeof import('./instagram-send'), 'prepareInstagramAiReply' | 'sendInstagramAiReply' | 'instagramRefusalCode'> | null
  messengerSend?: Pick<typeof import('./messenger-send'), 'prepareMessengerAiReply' | 'sendMessengerAiReply' | 'messengerRefusalCode'> | null
  /** Throws when the AI no longer owns the chat, the 24-hour window closed or a newer message came in. */
  stillOwned: () => Promise<void>
  webchat?: boolean
}): Promise<HandoffMessageResult> {
  const { accountId, conversationId, rules, instagramSend, messengerSend } = args
  if (!args.inboundMessageId || !rules.handoff_message_mode) return 'not_sent'
  // False until the sender's last check passed. It is cleared again for a second attempt: the sender only makes one
  // (another spelling of the phone number) after Meta refused the first.
  let reached = false
  try {
    let text = rules.handoff_message_mode === 'custom' && rules.handoff_message ? rules.handoff_message : await resolveHoldingMessage(accountId)
    // The holding message always fits Instagram (holding-message-rules.ts).
    if (instagramSend && utf8Bytes(text) > INSTAGRAM_MESSAGE_MAX_BYTES) text = await resolveHoldingMessage(accountId)
    await args.stillOwned()
    if (args.webchat) {
      // Atomic and keyed: a replayed job stores the one row it already stored. A refusal stores nothing.
      const { sendWebchatAiReply, WebchatAiRefusal } = await import('./webchat-send')
      try {
        await sendWebchatAiReply({ accountId, conversationId, contactId: args.contactId, text, key: handoffIntentKey(args.inboundMessageId), beforeSend: args.stillOwned })
      } catch (error) {
        if (error instanceof WebchatAiRefusal) { logAiEvent({ feature: 'handoff', reason: `webchat_${error.code}`, accountId }); return 'not_sent' }
        throw error
      }
      return 'sent'
    }
    let prepared: PreparedInstagramAiReply | null = null
    if (instagramSend) {
      try {
        prepared = await instagramSend.prepareInstagramAiReply(accountId, conversationId, text)
      } catch (error) {
        const code = instagramSend.instagramRefusalCode(error)
        if (!code) throw error
        logAiEvent({ feature: 'handoff', reason: code, accountId })
        return 'not_sent'
      }
    }
    let messengerPrepared: PreparedMessengerAiReply | null = null
    if (messengerSend) {
      try {
        messengerPrepared = await messengerSend.prepareMessengerAiReply(accountId, conversationId, text)
      } catch (error) {
        const code = messengerSend.messengerRefusalCode(error)
        if (!code) throw error
        logAiEvent({ feature: 'handoff', reason: code, accountId })
        return 'not_sent'
      }
    }
    const beforeSend = async () => {
      reached = false
      await args.stillOwned()
      reached = true
    }
    await dispatchOnce(accountId, handoffIntentKey(args.inboundMessageId), async () => {
      try {
        return prepared && instagramSend
          ? await instagramSend.sendInstagramAiReply(prepared, { beforeSend })
          : messengerPrepared && messengerSend
          ? await messengerSend.sendMessengerAiReply(messengerPrepared, { beforeSend })
          : await engineSendText({ accountId, userId: args.userId, conversationId, contactId: args.contactId, text, aiGenerated: true, beforeSend })
      } catch (error) {
        if (!reached) throw new NotDispatchedError('The hand-over message was refused before sending')
        throw error
      }
    })
    return 'sent'
  } catch (error) {
    // After the last check, only Meta's own refusal, or the sender's own word, proves that nothing was sent (also when saving the result failed).
    const refused = error instanceof NotDispatchedError || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)
    const uncertain = error instanceof UncertainDispatchError || (reached && !refused)
    logAiEvent({ feature: 'handoff', reason: uncertain ? 'message_uncertain' : 'message_not_sent', accountId, error })
    return uncertain ? 'uncertain' : 'not_sent'
  }
}
