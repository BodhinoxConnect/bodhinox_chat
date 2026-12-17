import { beforeEach, describe, expect, it, vi } from 'vitest'

// dispatchOnce on a stand-in for outbound_intents: 'accepted' replays, 'unknown' is never sent again.
const h = vi.hoisted(() => ({ intents: new Map<string, string>(), text: vi.fn(), buttons: vi.fn(), list: vi.fn(), template: vi.fn(), media: vi.fn(), refuses: vi.fn() }))
vi.mock('./agent-assets', () => ({ contactRefusesTemplates: h.refuses }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.text, engineSendInteractiveButtons: h.buttons, engineSendInteractiveList: h.list, engineSendMedia: h.media }))
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: h.template }))
vi.mock('@/lib/jobs/dispatch', async (original) => {
  const actual = await original<typeof import('@/lib/jobs/dispatch')>()
  return { ...actual, dispatchOnce: async (account: string, key: string, send: () => Promise<unknown>) => {
    const id = `${account}:${key}`
    const status = h.intents.get(id)
    if (status === 'accepted') return {}
    if (status === 'unknown') throw new actual.UncertainDispatchError()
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
