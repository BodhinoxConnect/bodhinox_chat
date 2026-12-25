import { beforeEach, describe, expect, it, vi } from 'vitest'

// dispatchOnce on a stand-in for outbound_intents: 'accepted' replays, 'unknown' is never sent again.
const h = vi.hoisted(() => ({ intents: new Map<string, string>(), text: vi.fn(), buttons: vi.fn(), list: vi.fn(), template: vi.fn(), media: vi.fn(), refuses: vi.fn() }))
vi.mock('./agent-assets', () => ({ contactRefusesTemplates: h.refuses }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.text, engineSendInteractiveButtons: h.buttons, engineSendInteractiveList: h.list, engineSendMedia: h.media }))
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: h.template }))
const c = vi.hoisted(() => ({ commerce: vi.fn(), log: vi.fn(), openCart: vi.fn(), activateCart: vi.fn(), closeOrder: vi.fn() }))
vi.mock('./reply-commerce', () => ({ openAiCart: c.openCart, activateAiCart: c.activateCart, closeAiOrderOfPlan: c.closeOrder }))
const g = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('./goods-order', () => ({ openAiGoodsOrder: g.open }))
vi.mock('@/lib/commerce/catalog-send', async (original) => ({ ...(await original<typeof import('@/lib/commerce/catalog-send')>()), sendCommerceMessage: c.commerce }))
vi.mock('./log', () => ({ logAiEvent: c.log }))
vi.mock('@/lib/jobs/dispatch', async (original) => {
  const actual = await original<typeof import('@/lib/jobs/dispatch')>()
  return { ...actual, dispatchOnce: async (account: string, key: string, send: () => Promise<unknown>) => {
    const id = `${account}:${key}`
    const status = h.intents.get(id)
    if (status === 'accepted') return {}
    if (status === 'unknown' || status === 'failed') throw new actual.UncertainDispatchError()
    try { const result = await send(); h.intents.set(id, 'accepted'); return result } catch (error) {
      h.intents.set(id, actual.refusedBeforeProvider(error) ? 'failed' : 'unknown')
      throw error
    }
  } }
})

import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import type { RichPlan } from './agent-assets'
import { FileNotSentError, replyIntentKey, sendWhatsAppReply } from './reply-send'

type Hooks = { beforeSend: () => Promise<void>; onSent: () => void }
const shown = { text: 'Which?', options: ['Yes'], visible: 'Which?\n\nOptions: Yes', asset: null }
const buttons: RichPlan = { ...shown, kind: 'interactive', payload: { kind: 'buttons', body: 'Which?', header: 'H', footer: 'F', buttons: [{ id: 'ai:b1', title: 'Yes' }] } }
const list: RichPlan = { ...shown, kind: 'interactive', payload: { kind: 'list', body: 'Which?', button_label: 'Go', sections: [{ rows: [{ id: 'ai:r1', title: 'Yes' }] }] } }
const template: RichPlan = { ...shown, kind: 'template', name: 'spring', language: 'en_US' }
const file: RichPlan = { text: 'Which?', options: [], visible: 'Which?\n[File: a.pdf]', asset: { kind: 'document', name: 'a.pdf' }, kind: 'file', mediaKind: 'document', link: '/api/media/object?x', filename: 'a.pdf' }
const ids = { accountId: 'acct-1', userId: 'u', conversationId: 'c', contactId: 'k' }
const beforeSend = vi.fn(async () => {})
const onSent = vi.fn()
const send = (plan: RichPlan | null, inboundMessageId: string | null = 'wamid.1', textFromTemplate = false) => sendWhatsAppReply({ ...ids, inboundMessageId, textFromTemplate, text: 'Which?', plan, beforeSend, onSent })
const ok = async (a: Hooks) => { await a.beforeSend(); a.onSent(); return { whatsapp_message_id: 'out' } }
const fails = (error: unknown) => async (a: Hooks) => { await a.beforeSend(); throw error }
const status = () => h.intents.get(`acct-1:${replyIntentKey('wamid.1')}`)

beforeEach(() => {
  h.intents.clear()
  onSent.mockReset()
  h.refuses.mockReset().mockResolvedValue(false)
  beforeSend.mockReset().mockResolvedValue(undefined)
  for (const fn of [h.text, h.buttons, h.list, h.template, h.media]) fn.mockReset().mockImplementation(ok)
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})

describe('the order summary with a confirm button (left-d)', () => {
  const goodsOrder = { sessionId: 's1', fallbackText: 'Which?\nhttps://app.test/s/x/p/1' } as unknown as NonNullable<Extract<RichPlan, { kind: 'interactive' }>['goodsOrder']>
  const summary: RichPlan = { ...buttons, goodsOrder } as RichPlan

  it('stores the cart and address after the last check and before the provider call, once', async () => {
    const calls: string[] = []
    beforeSend.mockImplementation(async () => { calls.push('check') })
    g.open.mockReset().mockImplementation(async () => { calls.push('open') })
    h.buttons.mockImplementation(async (a: Hooks) => { await a.beforeSend(); calls.push('meta'); a.onSent(); return { whatsapp_message_id: 'out' } })
    expect(await send(summary)).toBe(shown.visible)
    expect(calls).toEqual(['check', 'open', 'meta'])
    expect(g.open).toHaveBeenCalledWith('acct-1', goodsOrder)
    await send(summary)
    expect(g.open).toHaveBeenCalledTimes(1)
  })

  it('a shop refusal sends no buttons, and the product links go once as text', async () => {
    g.open.mockReset().mockRejectedValue(new Error('checkout_disabled'))
    const meta = vi.fn()
    h.buttons.mockImplementation(async (a: Hooks) => { await a.beforeSend(); meta(); return {} })
    expect(await send(summary)).toBe(goodsOrder.fallbackText)
    expect(meta).not.toHaveBeenCalled()
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(h.text.mock.calls[0][0]).toMatchObject({ text: goodsOrder.fallbackText })
    expect(status()).toBe('failed')
  })

  it('other buttons never open one', async () => {
    g.open.mockReset()
    await send(buttons)
    expect(g.open).not.toHaveBeenCalled()
  })
})

describe('sendWhatsAppReply', () => {
  it('sends plain text as before, without an intent, when there is no plan or no inbound id', async () => {
    expect(await send(null)).toBe('Which?')
    expect(h.text).toHaveBeenCalledWith({ ...ids, text: 'Which?', aiGenerated: true, beforeSend, onSent: expect.any(Function) })
    expect(onSent).toHaveBeenCalledWith('Which?')
    await send(buttons, null)
    expect(h.text).toHaveBeenCalledTimes(2)
    expect(h.buttons).not.toHaveBeenCalled()
    expect(h.intents.size).toBe(0)
  })

  it('sends each kind once, marked as the AI message, and a replay sends nothing', async () => {
    expect(await send(buttons)).toBe(shown.visible)
    expect(h.buttons).toHaveBeenCalledWith(expect.objectContaining({ ...ids, bodyText: 'Which?', headerText: 'H', footerText: 'F', buttons: [{ id: 'ai:b1', title: 'Yes' }], aiGenerated: true }))
    expect(onSent).toHaveBeenCalledWith(shown.visible)
    expect(await send(buttons)).toBe(shown.visible)
    expect(h.buttons).toHaveBeenCalledTimes(1)
    await send(template, 'wamid.2')
    expect(h.template).toHaveBeenCalledWith(expect.objectContaining({ ...ids, templateName: 'spring', language: 'en_US', bodyValuesOnly: true, aiGenerated: true }))
    await send(list, 'wamid.3')
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ buttonLabel: 'Go', sections: [{ rows: [{ id: 'ai:r1', title: 'Yes' }] }], aiGenerated: true }))
    expect(h.text).not.toHaveBeenCalled()
  })

  it.each([
    ['a check refused it before the last check', async () => { throw new Error('template paused') }],
    ['Meta refused it', fails(new MetaApiError('no', { httpStatus: 400, code: 132015 }))],
  ])('the same answer goes once as text when %s', async (_name, sender) => {
    h.template.mockImplementation(sender)
    expect(await send(template)).toBe('Which?')
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(onSent.mock.calls).toEqual([['Which?']])
  })

  it.each([
    ['a timeout', new DOMException('timed out', 'TimeoutError')],
    ['a Meta server error', new MetaApiError('oops', { httpStatus: 500 })],
  ])('after %s nothing more is sent, also on a replay', async (_name, error) => {
    h.buttons.mockImplementation(fails(error))
    await expect(send(buttons)).rejects.toThrow()
    expect(status()).toBe('unknown')
    h.buttons.mockImplementation(ok)
    await expect(send(buttons)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
    expect(h.buttons).toHaveBeenCalledTimes(1)
    expect(h.text).not.toHaveBeenCalled()
  })

  it('does not send text when the message was accepted but the sender failed after that', async () => {
    h.buttons.mockImplementation(async (a: Hooks) => { await ok(a); throw new MetaApiError('late', { httpStatus: 400 }) })
    await expect(send(buttons)).rejects.toThrow('late')
    expect(h.text).not.toHaveBeenCalled()
  })

  it('a contact who opted out meanwhile gets no template: the text the model wrote goes instead', async () => {
    h.refuses.mockResolvedValue(true)
    expect(await send(template)).toBe('Which?')
    expect(status()).toBe('failed')
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(onSent.mock.calls).toEqual([['Which?']])
    expect(await send(buttons, 'wamid.2')).toBe(shown.visible)
  })

  it.each([['with', template], ['without', null]])("nor a text that is only the template's words (%s the template still planned)", async (_name, plan) => {
    h.refuses.mockResolvedValue(true)
    await expect(send(plan, 'wamid.1', true)).rejects.toMatchObject({ name: 'TemplateConsentError' })
    expect(onSent).not.toHaveBeenCalled()
  })

  it("a pause before the sender's second attempt is certain: nothing to review", async () => {
    h.buttons.mockImplementation(fails(new BotRepliesPausedError()))
    h.text.mockRejectedValue(new BotRepliesPausedError())
    await expect(send(buttons)).rejects.toMatchObject({ name: 'BotRepliesPausedError' })
    expect(status()).toBe('failed')
  })

  it("a chat that changed hands gets neither, and the caller sees the check's own error", async () => {
    const stale = new Error('Human takeover')
    beforeSend.mockRejectedValue(stale)
    await expect(send(buttons)).rejects.toBe(stale)
    expect(status()).not.toBe('unknown')
    expect(h.text).not.toHaveBeenCalled()
    expect(onSent).not.toHaveBeenCalled()
  })
})

describe('a picture or document with the answer as its caption (v1.5-e)', () => {
  it('is one message through one intent, and a replay sends nothing', async () => {
    expect(await send(file)).toBe(file.visible)
    expect(h.media).toHaveBeenCalledWith(expect.objectContaining({ ...ids, kind: 'document', link: '/api/media/object?x', caption: 'Which?', filename: 'a.pdf', aiGenerated: true }))
    expect(status()).toBe('accepted')
    await send(file)
    expect(h.media).toHaveBeenCalledTimes(1)
    expect(h.text).not.toHaveBeenCalled()
    expect(onSent.mock.calls).toEqual([[file.visible]])
  })
  it.each([
    ['the file is gone or storage is not set up', async () => { throw new Error('Media not found in this workspace') }],
    ['Meta refused it', fails(new MetaApiError('no', { httpStatus: 400 }))],
  ])('the answer goes once as text when %s', async (_name, sender) => {
    h.media.mockImplementation(sender)
    expect(await send(file)).toBe('Which?')
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(onSent.mock.calls).toEqual([['Which?']])
  })
  it.each([['a timeout', new DOMException('timed out', 'TimeoutError')], ['a Meta server error', new MetaApiError('oops', { httpStatus: 500 })]])(
    'after %s neither the file nor the text is sent again', async (_name, error) => {
      h.media.mockImplementation(fails(error))
      await expect(send(file)).rejects.toThrow()
      h.media.mockImplementation(ok)
      await expect(send(file)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
      expect(h.media).toHaveBeenCalledTimes(1)
      expect(h.text).not.toHaveBeenCalled()
    })
  it('a chat that changed hands gets nothing', async () => {
    beforeSend.mockRejectedValue(new Error('Human takeover'))
    await expect(send(file)).rejects.toThrow('Human takeover')
    expect(h.text).not.toHaveBeenCalled()
  })
  it('an answer that was only the file name is not sent alone when the file is refused: a typed error for a hand-off', async () => {
    h.media.mockImplementation(fails(new MetaApiError('no', { httpStatus: 400 })))
    await expect(sendWhatsAppReply({ ...ids, inboundMessageId: 'wamid.1', textFromFile: true, text: 'price-list', plan: file, beforeSend, onSent }))
      .rejects.toBeInstanceOf(FileNotSentError)
    expect(h.text).not.toHaveBeenCalled()
    expect(onSent).not.toHaveBeenCalled()
    // Accepted: the caption went with the file, as before.
    h.intents.clear()
    h.media.mockImplementation(ok)
    expect(await sendWhatsAppReply({ ...ids, inboundMessageId: 'wamid.1', textFromFile: true, text: 'price-list', plan: file, beforeSend, onSent })).toBe(file.visible)
  })
})

describe('product cards and links (v1.5-f)', () => {
  type CommerceArgs = { beforeSend: () => Promise<void>; onAccepted: () => void }
  const products: RichPlan = {
    kind: 'products', text: 'Here you go', options: [], asset: null, visible: 'Here you go\n[Products: Tee]',
    message: { kind: 'product', product: { retailerId: 'TEE-M' }, body: 'Here you go' }, fallbackText: 'Here you go\nhttps://app.test/s/shop/p/1',
  }
  const link: RichPlan = { kind: 'link', text: 'Cart\nhttps://app.test/c/tok', options: [], asset: null, visible: 'Cart\n[Cart link]', fallbackText: 'Cart\nhttps://app.test/s/shop/p/1' }
  const sendFile = (plan: RichPlan) => sendWhatsAppReply({ ...ids, inboundMessageId: 'wamid.1', text: 'Tee', textFromFile: true, plan, beforeSend, onSent })
  const accepted = async (a: CommerceArgs) => { await a.beforeSend(); a.onAccepted(); return { whatsappMessageId: 'out', messageId: 'm' } }
  beforeEach(() => {
    c.commerce.mockReset().mockImplementation(accepted); c.log.mockReset()
    c.openCart.mockReset().mockResolvedValue(undefined); c.activateCart.mockReset().mockResolvedValue(undefined)
  })
  const onlyCodes = () => {
    for (const [event] of c.log.mock.calls) expect(Object.keys(event).sort()).toEqual(['accountId', 'feature', 'reason'])
    expect(JSON.stringify(c.log.mock.calls)).not.toMatch(/https?:|Here you go|Cart/)
  }

  it('sends the cards once through the catalogue sender under the reply intent, as the bot and marked as AI', async () => {
    expect(await sendFile(products)).toBe(products.visible)
    expect(c.commerce).toHaveBeenCalledTimes(1)
    expect(c.commerce.mock.calls[0][0]).toMatchObject({ accountId: 'acct-1', sender: 'bot', role: 'owner', conversationId: 'c', intentKey: 'ai-reply:wamid.1', aiGenerated: true, message: products.kind === 'products' ? products.message : null })
    expect(onSent).toHaveBeenCalledWith(products.visible)
    expect(h.text).not.toHaveBeenCalled()
  })
  it.each([
    ['a product the catalogue does not have', async () => { const { CommerceSendError } = await import('@/lib/commerce/catalog-send'); return new CommerceSendError('product_not_found') }],
    ["Meta's 131009", async () => new MetaApiError('Parameter value is not valid', { httpStatus: 400, code: 131009 })],
  ])('%s: the text with the product links goes once instead', async (_name, error) => {
    const thrown = await error()
    c.commerce.mockImplementation(async (a: CommerceArgs) => { await a.beforeSend(); throw thrown })
    expect(await sendFile(products)).toBe('Here you go\nhttps://app.test/s/shop/p/1')
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(h.text.mock.calls[0][0]).toMatchObject({ text: 'Here you go\nhttps://app.test/s/shop/p/1', aiGenerated: true })
    expect(c.log).toHaveBeenCalledWith({ feature: 'auto_reply', reason: 'commerce_send_refused', accountId: 'acct-1' })
    onlyCodes()
  })
  it('a catalogue refusal before the sender claims the intent marks it refused: a replay sends nothing again', async () => {
    const { CommerceSendError } = await import('@/lib/commerce/catalog-send')
    const { UncertainDispatchError } = await import('@/lib/jobs/dispatch')
    c.commerce.mockRejectedValue(new CommerceSendError('product_not_found'))
    expect(await sendFile(products)).toBe('Here you go\nhttps://app.test/s/shop/p/1')
    expect(status()).toBe('failed')
    await expect(sendFile(products)).rejects.toBeInstanceOf(UncertainDispatchError)
    expect(h.text).toHaveBeenCalledTimes(1)
  })
  it('an unclear send is kept for review: no text', async () => {
    const { UncertainDispatchError } = await import('@/lib/jobs/dispatch')
    c.commerce.mockRejectedValue(new UncertainDispatchError())
    await expect(sendFile(products)).rejects.toBeInstanceOf(UncertainDispatchError)
    expect(h.text).not.toHaveBeenCalled()
  })
  it('the chat changed hands: its own error, no text', async () => {
    const paused = new BotRepliesPausedError()
    beforeSend.mockRejectedValue(paused)
    c.commerce.mockImplementation(async (a: CommerceArgs) => { await a.beforeSend() })
    await expect(sendFile(products)).rejects.toBe(paused)
    expect(h.text).not.toHaveBeenCalled()
  })
  it('after Meta accepted, a failed message row never sends the text', async () => {
    c.commerce.mockImplementation(async (a: CommerceArgs) => { await a.beforeSend(); a.onAccepted(); throw new MetaApiError('x', { httpStatus: 400, code: 100 }) })
    await expect(sendFile(products)).rejects.toBeInstanceOf(MetaApiError)
    expect(h.text).not.toHaveBeenCalled()
  })
  it('a link plan goes as text inside the reply intent, once, and logs "[Cart link]"', async () => {
    expect(await sendFile(link)).toBe('Cart\n[Cart link]')
    expect(h.text).toHaveBeenCalledTimes(1)
    expect(h.text.mock.calls[0][0]).toMatchObject({ text: 'Cart\nhttps://app.test/c/tok', aiGenerated: true })
    expect(onSent).toHaveBeenCalledWith('Cart\n[Cart link]')
    expect(status()).toBe('accepted')
    await sendFile(link)
    expect(h.text).toHaveBeenCalledTimes(1)
  })
  const cart = { sessionId: 's1', url: 'https://app.test/c/tok', contactId: 'k', conversationId: 'c', whatsappConfigId: null, lines: [{ variantId: 'v', qty: 1 }], inboundMessageId: 'wamid.1' }
  const cartLink: RichPlan = { ...link, kind: 'link', fallbackText: 'Cart\nhttps://app.test/s/shop/p/1', cart }
  it('a cart is made only after the checks passed, and replaces other links only once Meta accepted', async () => {
    const order: string[] = []
    beforeSend.mockImplementation(async () => { order.push('check') })
    c.openCart.mockImplementation(async () => { order.push('open') })
    h.text.mockImplementation(async (a: Hooks) => { await a.beforeSend(); order.push('meta'); a.onSent(); return {} })
    c.activateCart.mockImplementation(async () => { order.push('activate') })
    expect(await sendFile(cartLink)).toBe('Cart\n[Cart link]')
    expect(order).toEqual(['check', 'open', 'meta', 'activate'])
    expect(c.openCart).toHaveBeenCalledWith('acct-1', cart)
    expect(c.activateCart).toHaveBeenCalledWith('acct-1', cart)
  })
  it('the chat changed hands before the send: no cart is made, nothing is revoked or queued', async () => {
    const paused = new BotRepliesPausedError()
    beforeSend.mockRejectedValue(paused)
    h.text.mockImplementation(fails(new Error('unreached')))
    await expect(sendFile(cartLink)).rejects.toBe(paused)
    expect(c.openCart).not.toHaveBeenCalled()
    expect(c.activateCart).not.toHaveBeenCalled()
  })
  it('the store refused the cart at send time: the product links go once instead, nothing activated', async () => {
    const { StoreError } = await import('@/lib/commerce/store-settings')
    c.openCart.mockRejectedValue(new StoreError('checkout_disabled'))
    expect(await sendFile(cartLink)).toBe('Cart\nhttps://app.test/s/shop/p/1')
    expect(h.text).toHaveBeenCalledTimes(2)
    expect(h.text.mock.calls[1][0]).toMatchObject({ text: 'Cart\nhttps://app.test/s/shop/p/1' })
    expect(c.activateCart).not.toHaveBeenCalled()
  })
  it("Meta refused the cart link: the product links go, the earlier links stay and no reminder is queued", async () => {
    h.text.mockImplementationOnce(fails(new MetaApiError('bad', { httpStatus: 400, code: 100 })))
    expect(await sendFile(cartLink)).toBe('Cart\nhttps://app.test/s/shop/p/1')
    expect(c.openCart).toHaveBeenCalledTimes(1)
    expect(c.activateCart).not.toHaveBeenCalled()
  })

  // v1.5-g: a payment link plan's order is closed only when its message certainly did not go.
  const payLink: RichPlan = { ...link, kind: 'link', text: 'Pay\nhttps://rzp.io/l/x', fallbackText: 'Pay\nhttps://app.test/s/shop/p/1', aiOrderId: 'order-1' }
  it('a payment link: sent, the order stays; a chat that changed hands or a refusal closes it; an unclear send never does', async () => {
    c.closeOrder.mockReset().mockResolvedValue(undefined)
    expect(await sendFile(payLink)).toBe(payLink.visible)
    expect(c.closeOrder).not.toHaveBeenCalled()
    h.intents.clear()
    const paused = new BotRepliesPausedError()
    beforeSend.mockRejectedValueOnce(paused)
    await expect(sendFile(payLink)).rejects.toBe(paused)
    expect(c.closeOrder).toHaveBeenCalledWith('acct-1', payLink)
    c.closeOrder.mockClear(); h.intents.clear()
    h.text.mockImplementationOnce(fails(new MetaApiError('bad', { httpStatus: 400, code: 100 })))
    expect(await sendFile(payLink)).toBe('Pay\nhttps://app.test/s/shop/p/1')
    expect(c.closeOrder).toHaveBeenCalledTimes(1)
    c.closeOrder.mockClear(); h.intents.clear()
    h.text.mockImplementationOnce(fails(new Error('socket hang up')))
    await expect(sendFile(payLink)).rejects.toThrow()
    expect(c.closeOrder).not.toHaveBeenCalled()
  })
})
