import { beforeEach, describe, expect, it, vi } from 'vitest'
import { engineSendInteractiveButtons, engineSendInteractiveList, engineSendMedia, engineSendText } from './meta-send'
import { engineSendInteractive } from '@/lib/automations/meta-send'
import { assertBotRepliesEnabled } from '@/lib/whatsapp/bot-pause'
import { assertOutboundAllowed } from '@/lib/billing/suspension'
import { providerMediaUrl } from '@/lib/storage/server'
import { sendInteractiveButtons, sendMediaMessage, sendTextMessage } from '@/lib/whatsapp/meta-api'

const h = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], active: true, flowScope: 'whatsapp',
  numbers: null as Record<string, unknown>[] | null, conversationNumber: null as string | null,
  insertError: null as { message: string } | null }))
vi.mock('@/lib/whatsapp/bot-pause', () => ({ assertBotRepliesEnabled: vi.fn(async () => {}) }))
vi.mock('@/lib/billing/suspension', () => ({ assertOutboundAllowed: vi.fn(async () => {}) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/storage/server', () => ({ providerMediaUrl: vi.fn(async (_account: string, url: string) => `signed:${url}`) }))
vi.mock('@/lib/whatsapp/meta-api', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'prompt' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'prompt' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'media' })),
  sendTextMessage: vi.fn(async () => ({ messageId: 'text' })),
}))
vi.mock('./admin-client', () => ({ databaseAdmin: () => ({ from: (table: string) => {
  const filters: Record<string, unknown> = {}
  let inserting = false
  const data = table === 'contacts' ? { id: 'contact', phone: '+15551234567' } : table === 'whatsapp_config' ? (h.numbers ?? { phone_number_id: 'phone', access_token: 'token' }) : table === 'flows' ? { id: 'flow', status: h.active ? 'active' : 'draft', channel_scope: h.flowScope } : { id: 'conversation', whatsapp_config_id: h.conversationNumber }
  const one = () => table === 'whatsapp_config' && h.numbers ? h.numbers.find((n) => n.id === filters.id) ?? null : data
  const builder = { select: () => builder, eq: (field: string, value: unknown) => { filters[field] = value; return builder }, update: () => builder,
    insert: (row: Record<string, unknown>) => { h.rows.push(row); inserting = true; return builder },
    maybeSingle: async () => ({ data: one(), error: null }), single: async () => ({ data: one(), error: null }),
    then: (resolve: (value: unknown) => unknown) => resolve({ data, error: inserting ? h.insertError : null }),
  }; return builder
} }) }))
describe('engine interactive delivery', () => {
  const base = { accountId: 'account', userId: 'user', conversationId: 'conversation', contactId: 'contact' }
  beforeEach(() => { h.rows = []; h.active = true; h.flowScope = 'whatsapp'; h.numbers = null; h.conversationNumber = null; h.insertError = null; vi.clearAllMocks() })
  it('rechecks AI ownership immediately before the external text send', async () => {
    await expect(engineSendText({ ...base, text: 'Reply', beforeSend: async () => { throw new Error('Human takeover') } })).rejects.toThrow('Human takeover')
    expect(sendTextMessage).not.toHaveBeenCalled()
  })
  it('reports a text as sent before saving it, so a failed save is not mistaken for an undelivered reply', async () => {
    h.insertError = { message: 'insert refused' }
    const onSent = vi.fn()
    await expect(engineSendText({ ...base, text: 'Reply', onSent })).rejects.toThrow()
    expect(sendTextMessage).toHaveBeenCalledTimes(1)
    expect(onSent).toHaveBeenCalledTimes(1)
  })
  it('does not report a text as sent when the ownership check refuses', async () => {
    const onSent = vi.fn()
    await expect(engineSendText({ ...base, text: 'Reply', onSent, beforeSend: async () => { throw new Error('Human takeover') } })).rejects.toThrow()
    expect(onSent).not.toHaveBeenCalled()
  })
  it('binds workflow actions once and saves the same IDs and original media delivered by a bot', async () => {
    await engineSendInteractiveButtons({ ...base, bodyText: 'Pick', media: { type: 'image', url: 'https://cdn.test/image' }, buttons: [{ id: 'old', title: 'Start', action: { type: 'flow', targetId: '11111111-1111-4111-8111-111111111111' } }] })
    const args = vi.mocked(sendInteractiveButtons).mock.calls[0][0]
    expect(args.media).toEqual({ type: 'image', url: 'signed:https://cdn.test/image' })
    expect(args.buttons[0].id).toMatch(/^qr_/)
    expect(h.rows[0]).toMatchObject({ sender_type: 'bot', interactive_payload: { media: { url: 'https://cdn.test/image' }, buttons: args.buttons } })
  })
  it('still sends an automation message whose button points at a website chat flow', async () => {
    h.flowScope = 'webchat'
    await engineSendInteractive({ ...base, payload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'old', title: 'Start', action: { type: 'flow', targetId: '11111111-1111-4111-8111-111111111111' } }] } })
    expect(sendInteractiveButtons).toHaveBeenCalledTimes(1)
  })
  it('retains flow edge IDs when no workflow action is configured', async () => {
    await engineSendInteractiveButtons({ ...base, bodyText: 'Pick', buttons: [{ id: 'edge-id', title: 'Next' }] })
    expect(vi.mocked(sendInteractiveButtons).mock.calls[0][0].buttons[0].id).toBe('edge-id')
  })
  it('sends a service button message past an agent pause, never past a suspended workspace', async () => {
    const args = { ...base, bodyText: 'Done', buttons: [{ id: 'again', title: 'Again' }] }
    vi.mocked(assertBotRepliesEnabled).mockRejectedValue(new Error('paused'))
    await engineSendInteractiveButtons({ ...args, serviceMessage: true })
    expect(assertBotRepliesEnabled).not.toHaveBeenCalled()
    expect(assertOutboundAllowed).toHaveBeenCalledTimes(2) // on entry and right before the request
    expect(h.rows[0].interactive_payload).not.toHaveProperty('serviceMessage')
    vi.mocked(assertOutboundAllowed).mockRejectedValueOnce(new Error('suspended'))
    await expect(engineSendInteractiveButtons({ ...args, serviceMessage: true })).rejects.toThrow('suspended')
    await expect(engineSendInteractiveButtons(args)).rejects.toThrow('paused')
    expect(sendInteractiveButtons).toHaveBeenCalledTimes(1)
    vi.mocked(assertBotRepliesEnabled).mockResolvedValue(undefined)
  })
  it('rejects inactive targets before sending', async () => {
    h.active = false
    await expect(engineSendInteractiveButtons({ ...base, bodyText: 'Pick', buttons: [{ id: 'old', title: 'Start', action: { type: 'flow', targetId: '11111111-1111-4111-8111-111111111111' } }] })).rejects.toThrow(/inactive/)
    expect(sendInteractiveButtons).not.toHaveBeenCalled()
  })
  it('preserves document metadata through automation delegation to list delivery', async () => {
    await engineSendInteractive({ ...base, payload: { kind: 'list', body: 'Choose', media: { type: 'document', url: 'https://cdn.test/doc', filename: 'menu.pdf' }, button_label: 'Menu', sections: [{ rows: [{ id: 'a', title: 'A' }] }] } })
    expect(sendMediaMessage).toHaveBeenCalledWith(expect.objectContaining({ link: 'signed:https://cdn.test/doc', filename: 'menu.pdf' }))
    expect(h.rows[0]).toMatchObject({ account_id: 'account', conversation_id: 'conversation', sender_type: 'bot', media_url: 'https://cdn.test/doc' })
    expect(h.rows[1]).toMatchObject({ interactive_payload: { media: { type: 'document', url: 'https://cdn.test/doc', filename: 'menu.pdf' } } })
  })
  describe('two numbers in one workspace', () => {
    const A = '11111111-1111-4111-8111-11111111111a'
    const B = '22222222-2222-4222-8222-22222222222b'
    const numbers = [
      { id: B, phone_number_id: 'pn-second', access_token: 'token', is_default: false, created_at: '2026-02-01T00:00:00Z' },
      { id: A, phone_number_id: 'pn-default', access_token: 'token', is_default: true, created_at: '2026-01-01T00:00:00Z' },
    ]
    it("sends a flow step from the conversation's number", async () => {
      h.numbers = numbers; h.conversationNumber = B
      await engineSendText({ ...base, text: 'Hi' })
      expect(sendTextMessage).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-second' }))
    })
    it('sends interactive steps from the conversation number too', async () => {
      h.numbers = numbers; h.conversationNumber = B
      await engineSendInteractiveButtons({ ...base, bodyText: 'Pick', buttons: [{ id: 'edge-id', title: 'Next' }] })
      expect(sendInteractiveButtons).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-second' }))
    })
    it('uses the default number for a legacy conversation without one', async () => {
      h.numbers = numbers; h.conversationNumber = null
      await engineSendText({ ...base, text: 'Hi' })
      expect(sendTextMessage).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-default' }))
    })
  })
})

describe('an AI reply with buttons or a list (v1.5-d)', () => {
  const base = { accountId: 'account', userId: 'user', conversationId: 'conversation', contactId: 'contact', bodyText: 'Pick' }
  beforeEach(() => { h.rows = []; h.active = true; h.flowScope = 'whatsapp'; h.numbers = null; h.insertError = null; vi.clearAllMocks() })
  it('marks the message, checks right before the send and reports it before saving', async () => {
    const order: string[] = []
    const hooks = { aiGenerated: true, beforeSend: async () => { order.push('check') }, onSent: () => { order.push(`sent:${h.rows.length}`) } }
    await engineSendInteractiveButtons({ ...base, ...hooks, buttons: [{ id: 'ai:b1', title: 'Yes' }] })
    await engineSendInteractiveList({ ...base, ...hooks, buttonLabel: 'Go', sections: [{ rows: [{ id: 'ai:r1', title: 'A' }] }] })
    expect(order).toEqual(['check', 'sent:0', 'check', 'sent:1'])
    expect(h.rows.map((r) => r.ai_generated)).toEqual([true, true])
    expect(vi.mocked(sendInteractiveButtons).mock.calls[0][0].buttons[0].id).toBe('ai:b1')
  })
  it('sends nothing when the check refuses, and a flow message stores no AI mark', async () => {
    const onSent = vi.fn()
    const buttons = [{ id: 'a', title: 'A' }]
    await expect(engineSendInteractiveButtons({ ...base, buttons, onSent, beforeSend: async () => { throw new Error('Human takeover') } })).rejects.toThrow('Human takeover')
    expect(sendInteractiveButtons).not.toHaveBeenCalled()
    expect(onSent).not.toHaveBeenCalled()
    await engineSendInteractiveButtons({ ...base, buttons })
    expect(h.rows[0]).not.toHaveProperty('ai_generated')
  })
})

describe('an AI reply with a picture or document (v1.5-e)', () => {
  const base = { accountId: 'account', userId: 'user', conversationId: 'conversation', contactId: 'contact', kind: 'document' as const, link: '/api/media/object?k', caption: 'Here', filename: 'a.pdf' }
  beforeEach(() => { h.rows = []; h.active = true; h.flowScope = 'whatsapp'; h.numbers = null; h.insertError = null; vi.clearAllMocks() })
  it('signs the link first, checks right before the send, and stores the file with the AI mark', async () => {
    const order: string[] = []
    vi.mocked(providerMediaUrl).mockImplementationOnce(async (_a, url) => { order.push('link'); return `signed:${url}` })
    vi.mocked(sendMediaMessage).mockImplementationOnce(async () => { order.push('send'); return { messageId: 'media' } })
    await engineSendMedia({ ...base, aiGenerated: true, beforeSend: async () => { order.push('check') }, onSent: () => { order.push(`sent:${h.rows.length}`) } })
    expect(order).toEqual(['link', 'check', 'send', 'sent:0'])
    expect(vi.mocked(sendMediaMessage).mock.calls[0][0]).toMatchObject({ link: 'signed:/api/media/object?k', caption: 'Here', filename: 'a.pdf' })
    expect(h.rows).toEqual([expect.objectContaining({ content_type: 'document', content_text: 'Here', ai_generated: true, media_url: '/api/media/object?k' })])
  })
  it('sends nothing without a link or when the check refuses', async () => {
    const beforeSend = vi.fn(async () => { throw new Error('Human takeover') })
    vi.mocked(providerMediaUrl).mockRejectedValueOnce(new Error('Media not found in this workspace'))
    await expect(engineSendMedia({ ...base, beforeSend })).rejects.toThrow('Media not found')
    expect(beforeSend).not.toHaveBeenCalled()
    await expect(engineSendMedia({ ...base, beforeSend })).rejects.toThrow('Human takeover')
    expect(sendMediaMessage).not.toHaveBeenCalled()
  })
  it('a flow or sequence message is stored as before', async () => {
    await engineSendMedia(base)
    expect(h.rows).toEqual([{ conversation_id: 'conversation', sender_type: 'bot', content_type: 'document', content_text: 'Here', message_id: 'media', status: 'sent' }])
  })
})
