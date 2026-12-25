// The one WhatsApp message of an AI reply (v1.5-d): plain text, or the planned buttons, list, saved message or template,
// or one picture or document with the answer as its caption (v1.5-e).
//
// Plain text goes exactly as before. A planned message goes out through one outbound intent keyed by the customer
// message, inside the inbound's stage checkpoint: an unclear result is kept for "Needs review" and nothing is sent
// after it, not even the text. Only when it is certain that nothing was sent (a check refused it, or Meta did) does the
// same answer go once as plain text; that sender repeats every check. A template, and a text that is only a template's
// own words, never goes to a contact who opted out meanwhile. Logs carry reason codes only.
//
// v1.5-f: product cards go through the catalogue sender under the same intent key (one intent per key, so not inside a
// second dispatchOnce); a certain refusal (a check, a product the catalogue cannot serve, Meta's 4xx) sends the text with
// the product links once instead. A link plan is text with server-made links, sent inside the same intent. A cart link's
// session is made only after the last check passed (openAiCart); it replaces the contact's other shop links and queues
// its reminder only once Meta accepted (activateAiCart). A refused cart sends the product links instead.
//
// left-d: an order summary with a confirm button (plan.goodsOrder) works the same way: the session holding its cart and
// address is written after the last check (goods-order.ts openAiGoodsOrder), and a refusal sends the product links instead.

import { engineSendInteractiveButtons, engineSendInteractiveList, engineSendMedia, engineSendText } from '@/lib/flows/meta-send'
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch'
import { WorkspaceSuspendedError } from '@/lib/billing/suspension'
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { contactRefusesTemplates, type RichPlan } from './agent-assets'
import { logAiEvent } from './log'

export const replyIntentKey = (inboundMessageId: string): string => `ai-reply:${inboundMessageId}`

/** Nothing was sent: the contact opted out and the answer was only a template. */
export class TemplateConsentError extends Error {
  constructor() { super('The contact may not get a template'); this.name = 'TemplateConsentError' }
}
/** The answer was only a file's or product's name and the file certainly did not go: the name alone is not sent. */
export class FileNotSentError extends Error {
  constructor() { super('The AI reply was only a file name and the file was not sent'); this.name = 'FileNotSentError' }
}


// The senders raise these before a provider call, also between two spellings of the phone number.
const stoppedBeforeProvider = (error: unknown) => error instanceof BotRepliesPausedError || error instanceof WorkspaceSuspendedError

/** Returns the visible text that went out. Throws what the sender threw; `beforeSend`'s own error comes back unchanged. */
export async function sendWhatsAppReply(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  /** Meta's id of the customer message. Without one only plain text is sent: "once" could not be kept. */
  inboundMessageId: string | null | undefined
  text: string
  /** `text` is only the chosen template's own words. */
  textFromTemplate?: boolean
  /** `text` is only the chosen file's or product's name: it never goes alone (FileNotSentError). */
  textFromFile?: boolean
  plan: RichPlan | null
  /** Throws when the AI no longer owns the chat. */
  beforeSend: () => Promise<void>
  /** Once Meta accepted the message, with the text the customer sees. */
  onSent: (visible: string) => void
}): Promise<string> {
  const { accountId, plan, inboundMessageId, text } = args
  const base = { accountId, userId: args.userId, conversationId: args.conversationId, contactId: args.contactId }
  const checkTemplateConsent = async () => {
    await args.beforeSend()
    if (await contactRefusesTemplates(accountId, args.contactId)) throw new TemplateConsentError()
  }
  // A products or link plan falls back to its own text with the product links, never to the item names alone.
  const fallback = plan && (plan.kind === 'products' || plan.kind === 'link') ? plan.fallbackText
    : plan?.kind === 'interactive' ? plan.goodsOrder?.fallbackText ?? null : null
  const sendText = async () => {
    if (args.textFromFile && fallback === null) throw new FileNotSentError()
    const out = fallback ?? text
    await engineSendText({ ...base, text: out, aiGenerated: true, beforeSend: args.textFromTemplate ? checkTemplateConsent : args.beforeSend, onSent: () => args.onSent(out) })
    return out
  }
  // A hand-over plan (v1.5-g) is acted on by the caller and never sent.
  if (plan?.kind === 'handoff') throw new Error('A hand-over plan is never sent')
  if (!plan || plan.kind === 'instagram' || plan.kind === 'webchat' || !inboundMessageId) return sendText()

  // reached: this reply's last check passed. Cleared again for the sender's second attempt (another spelling of the
  // phone number), which it makes only after Meta refused the first. The sender's own checks run before the hook, so
  // their refusals are also recognised by type (stoppedBeforeProvider).
  const state: { reached: boolean; accepted: boolean; stoodDown?: { error: unknown } } = { reached: false, accepted: false }
  const cart = plan.kind === 'link' ? plan.cart : undefined
  // Once Meta accepted the cart link: it becomes the contact's one live shop link and its reminder is queued.
  const activateCart = async () => { if (cart && state.accepted) await (await import('./reply-commerce')).activateAiCart(accountId, cart) }
  const hooks = {
    aiGenerated: true,
    beforeSend: async () => {
      state.reached = false
      try { await args.beforeSend() } catch (error) { state.stoodDown = { error }; throw error }
      if (plan.kind === 'template' && await contactRefusesTemplates(accountId, args.contactId)) throw new TemplateConsentError()
      // The cart is made only now, after every check and just before the provider call (a replay finds it made).
      if (cart) await (await import('./reply-commerce')).openAiCart(accountId, cart)
      if (plan.kind === 'interactive' && plan.goodsOrder) await (await import('./goods-order')).openAiGoodsOrder(accountId, plan.goodsOrder)
      state.reached = true
    },
    onSent: () => { state.accepted = true; args.onSent(plan.visible) },
  }
  if (plan.kind === 'products') {
    // Loaded only for product cards, as the template sender is.
    const { CommerceSendError, sendCommerceMessage } = await import('@/lib/commerce/catalog-send')
    try {
      await sendCommerceMessage({
        accountId, sender: 'bot', role: 'owner', conversationId: args.conversationId, message: plan.message,
        intentKey: replyIntentKey(inboundMessageId), aiGenerated: true,
        beforeSend: async () => {
          try { await args.beforeSend() } catch (error) { state.stoodDown = { error }; throw new NotDispatchedError('The AI no longer owns the chat') }
        },
        onAccepted: () => { state.accepted = true; args.onSent(plan.visible) },
      })
      return plan.visible
    } catch (error) {
      if (state.stoodDown) throw state.stoodDown.error
      const refused = error instanceof CommerceSendError || refusedBeforeProvider(error)
        || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)
      if (state.accepted || !refused) throw error
      // The catalogue refused before the sender claimed the reply intent: claim it as refused first, so a replay of this
      // job (the text sent, then a crash) finds it and sends nothing again.
      if (error instanceof CommerceSendError) {
        let claimed = false
        await dispatchOnce(accountId, replyIntentKey(inboundMessageId), async () => {
          claimed = true
          throw new NotDispatchedError('The catalogue refused the AI reply')
        }).catch(() => {})
        if (!claimed) throw new UncertainDispatchError()
      }
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_send_refused', accountId })
      return sendText()
    }
  }
  const send = async () => {
    if (plan.kind === 'link') return engineSendText({ ...base, text: plan.text, ...hooks })
    if (plan.kind === 'template') {
      const { engineSendTemplate } = await import('@/lib/automations/meta-send')
      return engineSendTemplate({ ...base, templateName: plan.name, language: plan.language, bodyValuesOnly: true, ...hooks })
    }
    if (plan.kind === 'file') return engineSendMedia({ ...base, kind: plan.mediaKind, link: plan.link, caption: plan.text, filename: plan.filename, ...hooks })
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
        if (!state.reached || (!state.accepted && stoppedBeforeProvider(error))) throw new NotDispatchedError('The AI reply was refused before sending')
        throw error
      }
    })
    await activateCart()
    return plan.visible
  } catch (error) {
    await activateCart()
    // The payment link (v1.5-g) certainly did not go: its order is closed, so it neither holds stock nor blocks the next one.
    const closeOrder = async () => { if (!state.accepted) await (await import('./reply-commerce')).closeAiOrderOfPlan(accountId, plan) }
    // The chat changed hands: no text either. The caller records why.
    if (state.stoodDown) { await closeOrder(); throw state.stoodDown.error }
    const refused = refusedBeforeProvider(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)
    if (state.accepted || !refused) throw error
    logAiEvent({ feature: 'auto_reply', reason: 'rich_send_refused', accountId })
    await closeOrder()
    return sendText()
  }
}
