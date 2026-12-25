import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AiConfig } from './types'
import { DEFAULT_HANDOFF_RULES, emptyAgentProfile } from './agent-profile'

// v1.5-d wiring: what the model's action turns into, and that nothing changes while the switch is off.
// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/inbox/handoff-reminder', () => ({ alertHandoffUnassigned: vi.fn(async () => 'skipped') }));
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  aiUnavailableReason: vi.fn(async (): Promise<string | null> => null),
  recordDailySkip: vi.fn<(input: { reason: string }) => Promise<boolean>>(async () => true),
  buildConversationContext: vi.fn(),
  retrieveKnowledgeScored: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAgentProfileTx: vi.fn(),
  recordUnanswered: vi.fn(),
  withTenant: vi.fn(),
  recordReplyEvent: vi.fn(),
  pickAgent: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    updatePayload: null as Record<string, unknown> | null,
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig, aiUnavailableReason: h.aiUnavailableReason }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledgeScored: h.retrieveKnowledgeScored }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ promptCharsOf: () => 0, usageLog: () => ({ totalTokens: 0 }) }))
vi.mock('./budget', () => ({ reserveAi: async () => ({}), settleAi: async () => {}, failAi: async () => {}, releaseAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('./unanswered', () => ({ recordUnanswered: h.recordUnanswered }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: h.recordDailySkip }))
vi.mock('./agent-profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agent-profile')>()),
  loadAgentProfileTx: h.loadAgentProfileTx,
}))
vi.mock('./agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agents')>()),
  pickAgent: h.pickAgent,
}))
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: vi.fn().mockRejectedValue(new Error('none')),
  conversationNumberDisconnected: vi.fn().mockResolvedValue(false),
  conversationNumberOnPhoneApp: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTypingIndicator: vi.fn() }))
vi.mock('./admin-client', () => ({
  databaseAdmin: () => ({
    from: () => {
      let payload: Record<string, unknown> | undefined
      const chain = {
        select: () => chain, eq: () => chain, is: () => chain, gt: () => chain, in: () => chain, order: () => chain,
        limit: () => Object.assign(Promise.resolve({ data: [], error: null }), { maybeSingle: () => chain.maybeSingle() }),
        maybeSingle: () => Promise.resolve({ data: h.state.conv ? { ...h.state.conv } : null, error: null }),
        update: (value: Record<string, unknown>) => { payload = value; return chain },
        then: (resolve: (value: unknown) => unknown) => {
          if (payload) h.state.updatePayload = payload
          return Promise.resolve({ error: null }).then(resolve)
        },
      }
      return chain
    },
    rpc: () => Promise.resolve({ data: sell.claimed, error: null }),
  }),
}))

const rich = vi.hoisted(() => ({ rows: [] as unknown[], send: vi.fn(), igSend: vi.fn(), igPrepare: vi.fn(), FileNotSentError: class FileNotSentError extends Error {} }))
vi.mock('./reply-send', () => ({ sendWhatsAppReply: rich.send, TemplateConsentError: class extends Error {}, FileNotSentError: rich.FileNotSentError }))
vi.mock('./instagram-send', () => ({
  assertInstagramAiReady: vi.fn(async () => {}), prepareInstagramAiReply: rich.igPrepare, sendInstagramAiReply: rich.igSend,
  sendInstagramAiTyping: vi.fn(async () => {}), instagramRefusalCode: () => null,
}))

const ctx = vi.hoisted(() => ({ plain: vi.fn(), photos: vi.fn(), live: vi.fn() }))
vi.mock('./customer-context', async (original) => ({
  ...(await original<typeof import('./customer-context')>()), loadCustomerContext: ctx.plain, loadCustomerContextForReply: ctx.photos, productPhotoLive: ctx.live,
}))

const sell = vi.hoisted(() => ({ plan: vi.fn(), close: vi.fn(async () => {}), claimed: true }))
vi.mock('./reply-commerce', async (original) => ({ ...(await original<typeof import('./reply-commerce')>()), planCommerceReply: sell.plan, closeAiOrderOfPlan: sell.close }))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', configOwnerUserId: 'user-1', inboundMessageId: 'wamid.1', routingChecked: true }
const QUESTION = 'What do you sell?'

function aiConfig(): AiConfig {
  return {
    provider: 'openai', model: 'gpt-test', baseUrl: null, apiKey: 'sk-test', systemPrompt: 'Legacy prompt text',
    isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 10, handoffAgentId: null, embeddingsApiKey: null,
  }
}

const BUTTONS = { type: 'buttons', options: ['Tea', 'Coffee'] }
const REF = '33333333-3333-4333-8333-333333333333'
const agent = (over: object = {}) => ({ kind: 'agent', agent: {
  id: REF, name: 'Shop', role: 'sales', instructions: 'Help.', tone: null, channels: ['whatsapp', 'instagram'], hours: { mode: 'always', from: null, to: null },
  handoff_rules: { ...DEFAULT_HANDOFF_RULES, on_low_confidence: false }, instagram_quick_replies: ['Fixed'], enabled: true, is_default: false, position: 0, created_at: '', updated_at: '',
  rich_replies: true, ...over,
} })
const prompt = () => h.generateReply.mock.calls[0][0].systemPrompt as string
const recorded = () => h.recordReplyEvent.mock.calls.map((c) => c[0])

beforeEach(() => {
  vi.clearAllMocks()
  h.state.conv = {
    message_id: 'wamid.1', last_customer_message_at: new Date().toISOString(), bot_paused: false,
    assigned_agent_id: null, ai_autoreply_disabled: false, ai_reply_count: 0,
  }
  h.state.updatePayload = null
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: QUESTION }])
  h.retrieveKnowledgeScored.mockResolvedValue({ chunks: [], retrieval: null })
  h.generateReply.mockResolvedValue({ text: 'We ship worldwide.', handoff: false, usage: null })
  h.engineSendText.mockResolvedValue({})
  h.loadAgentProfileTx.mockResolvedValue(emptyAgentProfile())
  h.pickAgent.mockResolvedValue({ kind: 'legacy' })
  h.recordUnanswered.mockResolvedValue({ id: 'q1', occurrences: 1 })
  h.withTenant.mockImplementation((_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => rich.rows }))
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
  ctx.plain.mockResolvedValue(null)
  rich.rows = []
  rich.send.mockImplementation(async (a: { text: string; plan: { visible: string } | null; onSent: (v: string) => void }) => { const v = a.plan?.visible ?? a.text; a.onSent(v); return v })
  rich.igPrepare.mockResolvedValue({ prepared: true })
  rich.igSend.mockResolvedValue(undefined)
  h.pickAgent.mockResolvedValue(agent())
  h.generateReply.mockResolvedValue({ text: 'Tea or coffee?', handoff: false, usage: null, action: BUTTONS })
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {})
  }
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('auto-reply with buttons, lists and allowed messages', () => {
  it('teaches the block and sends the planned message, and logs what the customer saw', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(prompt()).toContain('[[ACTION')
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ inboundMessageId: 'wamid.1', text: 'Tea or coffee?', plan: { kind: 'interactive', options: ['Tea', 'Coffee'] } })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied', replyText: 'Tea or coffee?\n\nOptions: Tea, Coffee' })])
  })

  it.each([
    ['the deployment', () => { vi.stubEnv('AI_RICH_REPLIES_ENABLED', '') }],
    ['the agent', () => { h.pickAgent.mockResolvedValue(agent({ rich_replies: false })) }],
  ])('with %s off: the same prompt as before, and the action is ignored', async (_name, off) => {
    off()
    await dispatchInboundToAiReply(ARGS)
    expect(prompt()).not.toContain('ACTION')
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Tea or coffee?', plan: null })
    expect(recorded()).toEqual([expect.objectContaining({ replyText: 'Tea or coffee?' })])
  })

  it('a refused label costs only the buttons', async () => {
    h.generateReply.mockResolvedValue({ text: 'Tea or coffee?', handoff: false, usage: null, action: { type: 'buttons', options: ['evil.example/pay'] } })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Tea or coffee?', plan: null })
  })

  it("an answer that is only an allowed message is checked and can go with that message's own words", async () => {
    rich.rows = [{ kind: 'saved_message', ref_id: REF, title: 'Menu', when_to_use: '', data: { kind: 'interactive', interactive_payload: { kind: 'buttons', body: 'Our menu', buttons: [{ id: 'x', title: 'Order' }] } } }]
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: { type: 'asset', id: 'A1' } })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Our menu', plan: { kind: 'interactive', asset: { name: 'Menu' } } })
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: { type: 'asset', id: 'A2' } })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(recorded().at(-1)).toMatchObject({ outcome: 'handed_off' })
  })

  it("on Instagram the model's buttons replace the agent's fixed ones; without any the fixed ones stay", async () => {
    h.state.conv!.channel = 'instagram'
    h.loadAiConfig.mockResolvedValue({ ...aiConfig(), instagramAutoReplyEnabled: true })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.igPrepare.mock.calls[0].at(-1)).toEqual({ quickReplies: ['Tea', 'Coffee'] })
    expect(prompt()).toContain('"type":"buttons"')
    expect(prompt()).not.toContain('"type":"list"')
    expect(recorded()).toEqual([expect.objectContaining({ replyText: 'Tea or coffee?\n\nOptions: Tea, Coffee' })])
    h.generateReply.mockResolvedValue({ text: 'We sell tea.', handoff: false, usage: null })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.igPrepare.mock.calls.at(-1)?.at(-1)).toEqual({ quickReplies: ['Fixed'] })
    expect(rich.send).not.toHaveBeenCalled()
  })
})

describe('files and product photos (v1.5-e)', () => {
  const photo = { id: 'P1', name: 'Cotton Kurta', productId: REF, mediaId: REF, link: '/api/media/object?bucket=chat-media&key=k.jpg' }
  beforeEach(() => {
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true')
    ctx.plain.mockResolvedValue('- Cotton Kurta: 499')
    ctx.photos.mockResolvedValue({ block: '- Cotton Kurta: 499, photo P1', photos: [photo], items: [] })
    ctx.live.mockResolvedValue(true)
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'cotton kurta?' }, { role: 'assistant', content: 'Yes, 499.' }, { role: 'user', content: 'send photo' }])
    h.generateReply.mockResolvedValue({ text: 'This is it.', handoff: false, usage: null, action: { type: 'photo', id: 'P1' } })
  })

  it("sends the product's photo with the answer, once, found from what was said before", async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(ctx.photos).toHaveBeenCalledWith('acct-1', 'contact-1', 'conv-1', 'send photo', 'cotton kurta? Yes, 499.', { photos: true, items: false })
    expect(ctx.plain).not.toHaveBeenCalled()
    expect(prompt()).toContain('P1 (product photo) "Cotton Kurta"')
    expect(prompt()).not.toContain('k.jpg')
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'This is it.', plan: { kind: 'file', mediaKind: 'image', link: photo.link } })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied', replyText: 'This is it.\n[Photo: Cotton Kurta]' })])
  })
  it('answers with the product name as the caption when the model wrote only the block', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: { type: 'photo', id: 'P1' } })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Cotton Kurta', plan: { kind: 'file' } })
  })
  it('hands off instead of sending only the product name when the photo cannot go (gone now, or refused)', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: { type: 'photo', id: 'P1' } })
    ctx.live.mockResolvedValue(false)
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'handed_off', reason: 'guard_blocked' })])

    h.recordReplyEvent.mockClear()
    ctx.live.mockResolvedValue(true)
    rich.send.mockRejectedValueOnce(new rich.FileNotSentError())
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Cotton Kurta', textFromFile: true, plan: { kind: 'file' } })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'handed_off', reason: 'guard_blocked' })])
  })
  it('a written answer is not marked as only a file name', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ textFromFile: false })
  })
  it('answers with text when the photo is gone or the shop could not be read', async () => {
    ctx.live.mockResolvedValue(false)
    await dispatchInboundToAiReply(ARGS)
    ctx.photos.mockResolvedValue({ block: null, photos: [], items: [] })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls.map((c) => [c[0].text, c[0].plan])).toEqual([['This is it.', null], ['This is it.', null]])
  })
  it('sends no file on a handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true, usage: null, action: { type: 'photo', id: 'P1' } })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).not.toHaveBeenCalled()
  })
  it('with the switch off: the old shop read, the old prompt, and a photo block is ignored', async () => {
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
    await dispatchInboundToAiReply(ARGS)
    expect(ctx.photos).not.toHaveBeenCalled()
    expect(ctx.plain).toHaveBeenCalledWith('acct-1', 'contact-1', 'send photo')
    expect(prompt()).not.toMatch(/photo|caption/)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'This is it.', plan: null })
  })
})

describe('selling from the catalogue (v1.5-f)', () => {
  const tee = { id: 'S1', productId: REF, variantId: REF, name: 'Blue Tee (M)', sku: 'TEE-M', retailerId: 'TEE-M', productUrl: 'https://app.test/s/shop/p/1' }
  const cards = { kind: 'products', text: 'Here it is.', options: [], asset: null, visible: 'Here it is.\n[Products: Blue Tee (M)]',
    message: { kind: 'product', product: { retailerId: 'TEE-M' }, body: 'Here it is.' }, fallbackText: 'Here it is.\nhttps://app.test/s/shop/p/1' }
  const PRODUCTS = { type: 'products', title: 'Picks', ids: ['S1'] }
  beforeEach(() => {
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    h.pickAgent.mockResolvedValue(agent({ selling: true }))
    ctx.photos.mockResolvedValue({ block: '- S1 Blue Tee (M): 499, card', photos: [], items: [tee] })
    sell.plan.mockResolvedValue(cards)
    h.generateReply.mockResolvedValue({ text: 'Here it is.', handoff: false, usage: null, action: PRODUCTS })
  })

  it('reads the shop items, teaches them, and sends the planned cards once with the customer message id', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(ctx.photos).toHaveBeenCalledWith('acct-1', 'contact-1', 'conv-1', QUESTION, '', { photos: false, items: true })
    expect(ctx.plain).not.toHaveBeenCalled()
    expect(prompt()).toContain('S1 "Blue Tee (M)" (card)')
    expect(prompt()).not.toContain('TEE-M')
    expect(sell.plan).toHaveBeenCalledTimes(1)
    expect(sell.plan.mock.calls[0][1]).toMatchObject({ action: PRODUCTS, text: 'Here it is.', reply: { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' } })
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ inboundMessageId: 'wamid.1', plan: cards, textFromFile: false })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied', replyText: cards.visible })])
  })
  it('a block-only reply whose plan cannot be made hands over instead of sending item names', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: { type: 'cart_link', items: [{ id: 'S1', qty: 2 }] } })
    sell.plan.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'handed_off', reason: 'guard_blocked' })])
  })
  it('a block-only reply is marked as only names, so the sender never sends them alone', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null, action: PRODUCTS })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Blue Tee (M)', textFromFile: true, plan: cards })
  })
  it.each([
    ['the deployment', () => { vi.stubEnv('AI_SELLING_ENABLED', '') }],
    ['the agent', () => { h.pickAgent.mockResolvedValue(agent({ selling: false })) }],
  ])('with %s off: the old shop read and prompt, no plan, the plain text', async (_name, off) => {
    off()
    await dispatchInboundToAiReply(ARGS)
    expect(ctx.photos).not.toHaveBeenCalled()
    expect(prompt()).not.toMatch(/cart|"products"/)
    expect(sell.plan).not.toHaveBeenCalled()
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Here it is.', plan: null })
  })
})

describe('auto-reply taking the order (v1.5-g)', () => {
  const tee = { id: 'S1', productId: REF, variantId: REF, name: 'Blue Tee (M)', sku: 'TEE-M', retailerId: null, productUrl: 'https://app.test/s/shop/p/1' }
  const PAY = { type: 'payment_link', items: [{ id: 'S1', qty: 2 }] }
  beforeEach(() => {
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true')
    h.pickAgent.mockResolvedValue(agent({ selling: true, order_max_minor: 500_000, sales_followup_text: null }))
    ctx.photos.mockResolvedValue({ block: '- S1 Blue Tee (M): 499', photos: [], items: [tee] })
    h.generateReply.mockResolvedValue({ text: 'Your order is ready.', handoff: false, usage: null, action: PAY })
  })

  it('teaches payment_link only for an agent with a limit', async () => {
    sell.plan.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(prompt()).toContain('"type":"payment_link"')
    expect(sell.plan.mock.calls[0][1].context.orderTaking).toEqual({ maxMinor: 500_000, followupText: null, agentId: REF, goods: false })
    vi.clearAllMocks()
    h.pickAgent.mockResolvedValue(agent({ selling: true, order_max_minor: null }))
    h.generateReply.mockResolvedValue({ text: 'Your order is ready.', handoff: false, usage: null, action: PAY })
    await dispatchInboundToAiReply(ARGS)
    expect(prompt()).not.toContain('payment_link')
  })

  it('a payment link reply that lost its slot is never sent and its order is closed at once', async () => {
    const planned = { kind: 'link', text: 'Pay\nhttps://rzp.io/l/x', fallbackText: 'Pay', options: [], asset: null, visible: 'Pay\n[Payment link]', aiOrderId: 'o1' }
    sell.plan.mockResolvedValue(planned)
    sell.claimed = false
    try {
      await dispatchInboundToAiReply(ARGS)
    } finally {
      sell.claimed = true
    }
    expect(rich.send).not.toHaveBeenCalled()
    expect(sell.close).toHaveBeenCalledWith(expect.any(String), planned)
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'skipped', reason: 'slot_lost' })])
  })

  it('an unclear payment link: hands over, records payment_unclear and sends nothing', async () => {
    sell.plan.mockResolvedValue({ kind: 'handoff', reason: 'payment_unclear', text: '', options: [], asset: null, visible: '' })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'handed_off', reason: 'payment_unclear' })])
  })

  it('with the switch off: no payment_link in the prompt, the block is dropped and the plain text goes, nothing is made', async () => {
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', '')
    const actual = await vi.importActual<typeof import('./reply-commerce')>('./reply-commerce')
    sell.plan.mockImplementation((...args: Parameters<typeof actual.planCommerceReply>) => actual.planCommerceReply(...args))
    await dispatchInboundToAiReply(ARGS)
    expect(prompt()).not.toContain('payment_link')
    expect(sell.plan.mock.calls[0][1].context.orderTaking).toBeUndefined()
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ text: 'Your order is ready.', plan: null })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied' })])
  })
})
