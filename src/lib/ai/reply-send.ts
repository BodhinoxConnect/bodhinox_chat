// The one WhatsApp message of an AI reply (v1.5-d): plain text, or the planned buttons, list, saved message or template.
//
// Plain text goes exactly as before. A planned message goes out through one outbound intent keyed by the customer
// message, inside the inbound's stage checkpoint: an unclear result is kept for "Needs review" and nothing is sent
// after it, not even the text. Only when it is certain that nothing was sent (a check refused it, or Meta did) does the
// same answer go once as plain text; that sender repeats every check. Logs carry reason codes only.

import { engineSendInteractiveButtons, engineSendInteractiveList, engineSendText } from '@/lib/flows/meta-send'
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider } from '@/lib/jobs/dispatch'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import type { RichPlan } from './agent-assets'
import { logAiEvent } from './log'

export const replyIntentKey = (inboundMessageId: string): string => `ai-reply:${inboundMessageId}`

/** Returns the visible text that went out. Throws what the sender threw; `beforeSend`'s own error comes back unchanged. */
export async function sendWhatsAppReply(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  /** Meta's id of the customer message. Without one only plain text is sent: "once" could not be kept. */
  inboundMessageId: string | null | undefined
  text: string
  plan: RichPlan | null
  /** Throws when the AI no longer owns the chat. */
  beforeSend: () => Promise<void>
  /** Once Meta accepted the message, with the text the customer sees. */
  onSent: (visible: string) => void
}): Promise<string> {
  const { accountId, plan, inboundMessageId, text } = args
  const base = { accountId, userId: args.userId, conversationId: args.conversationId, contactId: args.contactId }
  const sendText = async () => {
    await engineSendText({ ...base, text, aiGenerated: true, beforeSend: args.beforeSend, onSent: () => args.onSent(text) })
    return text
  }
  if (!plan || plan.kind === 'instagram' || !inboundMessageId) return sendText()

  // reached: the sender's last check passed. Cleared again for the sender's second attempt (another spelling of the
  // phone number), which it makes only after Meta refused the first.
  const state: { reached: boolean; accepted: boolean; stoodDown?: { error: unknown } } = { reached: false, accepted: false }
  const hooks = {
    aiGenerated: true,
    beforeSend: async () => {
      state.reached = false
      try { await args.beforeSend() } catch (error) { state.stoodDown = { error }; throw error }
      state.reached = true
    },
    onSent: () => { state.accepted = true; args.onSent(plan.visible) },
  }
  const send = async () => {
    if (plan.kind === 'template') {
      const { engineSendTemplate } = await import('@/lib/automations/meta-send')
      return engineSendTemplate({ ...base, templateName: plan.name, language: plan.language, bodyValuesOnly: true, ...hooks })
    }
    const p = plan.payload
    const common = { ...base, bodyText: p.body, headerText: p.header, footerText: p.footer, ...(p.media ? { media: p.media } : {}), ...hooks }
    return p.kind === 'buttons' ? engineSendInteractiveButtons({ ...common, buttons: p.buttons })
      : engineSendInteractiveList({ ...common, buttonLabel: p.button_label, sections: p.sections })
  }
  try {
    await dispatchOnce(accountId, replyIntentKey(inboundMessageId), async () => {
      try {
        return await send()
      } catch (error) {
        if (!state.reached) throw new NotDispatchedError('The AI reply was refused before sending')
        throw error
      }
    })
    return plan.visible
  } catch (error) {
    // The chat changed hands: no text either. The caller records why.
    if (state.stoodDown) throw state.stoodDown.error
    const refused = refusedBeforeProvider(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)
    if (state.accepted || !refused) throw error
    logAiEvent({ feature: 'auto_reply', reason: 'rich_send_refused', accountId })
    return sendText()
  }
}
