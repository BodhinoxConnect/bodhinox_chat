import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AiConfig } from './types'
import { DEFAULT_HANDOFF_RULES, emptyAgentProfile } from './agent-profile'

// left-d wiring: a tap on the AI's order confirm button places the order with no model call; everything else is as before.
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
const goods = vi.hoisted(() => ({ read: vi.fn(), rich: vi.fn(), tap: vi.fn(), reserve: vi.fn(async () => ({})) }))
vi.mock('./agent-assets', async (original) => ({ ...(await original<typeof import('./agent-assets')>()), loadRichContext: goods.rich }))
vi.mock('./goods-order', async (original) => ({ ...(await original<typeof import('./goods-order')>()), planGoodsOrderTap: goods.tap }))
vi.mock('./budget', () => ({ reserveAi: goods.reserve, settleAi: async () => {}, failAi: async () => {}, releaseAi: async () => {}, chatTokenEstimate: () => 1 }))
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
    from: (table: string) => {
      let payload: Record<string, unknown> | undefined
      let columns = ''
      const chain = {
        select: (c: string) => { columns = c; return chain }, eq: () => chain, is: () => chain, gt: () => chain, in: () => chain, order: () => chain,
        limit: () => Object.assign(table === 'messages' && columns.includes('interactive_reply_id') ? Promise.resolve(goods.read()) : Promise.resolve({ data: [], error: null }), { maybeSingle: () => chain.maybeSingle() }),
        maybeSingle: () => Promise.resolve({ data: h.state.conv ? { ...h.state.conv } : null, error: null }),
        update: (value: Record<string, unknown>) => { payload = value; return chain },
        then: (resolve: (value: unknown) => unknown) => {
          if (payload) h.state.updatePayload = payload
          return Promise.resolve({ error: null }).then(resolve)
        },
      }
      return chain
    },
    rpc: async () => { sell.onClaim(); return { data: sell.claimed, error: null } },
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

const sell = vi.hoisted(() => ({ plan: vi.fn(), close: vi.fn(async () => {}), claimed: true, onClaim: vi.fn() }))
vi.mock('./reply-commerce', async (original) => ({ ...(await original<typeof import('./reply-commerce')>()), planCommerceReply: sell.plan, closeAiOrderOfPlan: sell.close }))

import { dispatchInboundToAiReply } from './auto-reply'
import { goodsOrderTapId } from './goods-order'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', configOwnerUserId: 'user-1', inboundMessageId: 'wamid.1', routingChecked: true }
const QUESTION = 'Yes, confirm'

function aiConfig(): AiConfig {
  return {
    provider: 'openai', model: 'gpt-test', baseUrl: null, apiKey: 'sk-test', systemPrompt: 'Legacy prompt text',
    isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 10, handoffAgentId: null, embeddingsApiKey: null,
  }
}

const REF = '33333333-3333-4333-8333-333333333333'
const agent = (over: object = {}) => ({ kind: 'agent', agent: {
  id: REF, name: 'Shop', role: 'sales', instructions: 'Help.', tone: null, channels: ['whatsapp', 'instagram'], hours: { mode: 'always', from: null, to: null },
  handoff_rules: { ...DEFAULT_HANDOFF_RULES, on_low_confidence: false }, instagram_quick_replies: ['Fixed'], enabled: true, is_default: false, position: 0, created_at: '', updated_at: '',
  rich_replies: true, ...over,
} })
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
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {})
  }
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

const SESSION = '44444444-4444-4444-8444-444444444444'
const TAP = goodsOrderTapId(SESSION, 54_900)
const TAKING = { maxMinor: 500_000, followupText: null, agentId: REF, goods: true }
const PLAN = { kind: 'link', text: 'Pay here\nhttps://app.test/c/x', fallbackText: 'We could not send it', options: [], asset: null, visible: 'Pay here\n[Payment link]', aiOrderId: 'o1' }
const context = (over: object = {}) => ({ channel: 'whatsapp', agentId: REF, assets: [], orderTaking: { ...TAKING, ...over } })
const row = (id: string | null, over: object = {}) => ({ message_id: 'wamid.1', sender_type: 'customer', interactive_reply_id: id, created_at: new Date().toISOString(), ...over })
const history = (...rows: object[]) => goods.read.mockResolvedValue({ data: rows, error: null })
const modelAnswered = () => {
  expect(goods.tap).not.toHaveBeenCalled()
  expect(h.generateReply).toHaveBeenCalledTimes(1)
  expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied', replyText: 'We ship worldwide.' })])
}

describe("a tap on the AI's order confirm button (left-d)", () => {
  beforeEach(() => {
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true')
    sell.claimed = true
    history(row(TAP))
    goods.rich.mockResolvedValue(context())
    goods.tap.mockResolvedValue(PLAN)
  })

  it('switch off: the message row is not read and the model answers', async () => {
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', '')
    await dispatchInboundToAiReply(ARGS)
    expect(goods.read).not.toHaveBeenCalled()
    modelAnswered()
  })

  it.each([null, 'ai:b1', 'qr_token'])('a typed yes or another button (%s) goes to the model and never places an order', async (id) => {
    history(row(id))
    await dispatchInboundToAiReply(ARGS)
    modelAnswered()
  })

  it('workspace setting off: the tap is plain text for the model', async () => {
    goods.rich.mockResolvedValue(context({ goods: false }))
    await dispatchInboundToAiReply(ARGS)
    modelAnswered()
  })

  it('places the order without the model or an AI credit and sends the answer once, keyed by the tap', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(goods.tap).toHaveBeenCalledTimes(1)
    expect(goods.tap.mock.calls[0][1]).toEqual({ tap: { sessionId: SESSION, totalMinor: 54_900 }, orderTaking: TAKING,
      reply: { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' } })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(goods.reserve).not.toHaveBeenCalled()
    expect(rich.send).toHaveBeenCalledTimes(1)
    expect(rich.send.mock.calls[0][0]).toMatchObject({ inboundMessageId: 'wamid.1', text: PLAN.text, plan: PLAN })
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied', reason: 'answered', replyText: PLAN.visible })])
  })

  it('an unknown outcome: a person takes over and nothing is sent', async () => {
    goods.tap.mockResolvedValue({ kind: 'handoff', reason: 'payment_unclear', text: '', options: [], asset: null, visible: '' })
    await dispatchInboundToAiReply(ARGS)
    expect(rich.send).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'handed_off', reason: 'payment_unclear' })])
  })

  it('a tap followed by "ok" is still acted on, answered under the newest message', async () => {
    history(row(null, { content_type: 'text', content_text: 'ok' }), row(TAP, { message_id: 'wamid.0' }), row(null, { message_id: 'wamid.s', sender_type: 'bot' }))
    await dispatchInboundToAiReply(ARGS)
    expect(goods.tap.mock.calls[0][1]).toMatchObject({ tap: { sessionId: SESSION, totalMinor: 54_900 }, reply: { inboundMessageId: 'wamid.1' } })
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it.each([
    ['no, cancel', ['no, cancel']], ['make it 1 not 2', ['make it 1 not 2']], ['a change with an ok after it', ['ok', 'make it 1 not 2', 'thanks']],
  ])('a tap followed by %s places nothing: the model reads the words, and a new tap still orders', async (_name, texts) => {
    const words = texts.map((content_text, i) => row(null, { message_id: `wamid.${1 - i}`, content_type: 'text', content_text }))
    history(...words, row(TAP, { message_id: 'wamid.tap' }))
    await dispatchInboundToAiReply(ARGS)
    modelAnswered()
    history(row(TAP), row(null, { message_id: 'wamid.b', sender_type: 'bot' }), ...words.slice(1), row(TAP, { message_id: 'wamid.tap' }))
    await dispatchInboundToAiReply(ARGS)
    expect(goods.tap).toHaveBeenCalledTimes(1)
  })

  it('a lost reply slot, or a chat paused before the order, places nothing: the summary stays usable', async () => {
    sell.claimed = false
    await dispatchInboundToAiReply(ARGS)
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'skipped', reason: 'slot_lost' })])
    sell.claimed = true
    h.recordReplyEvent.mockClear()
    goods.rich.mockImplementation(async () => { h.state.conv!.bot_paused = true; return context() })
    await dispatchInboundToAiReply(ARGS)
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'skipped' })])
    expect(sell.onClaim).toHaveBeenCalledTimes(1)
    expect(goods.tap).not.toHaveBeenCalled()
    expect(rich.send).not.toHaveBeenCalled()
  })

  it('a message that arrives while the order is placed does not stop its answer', async () => {
    goods.tap.mockImplementation(async () => { h.state.conv!.message_id = 'wamid.2'; return PLAN })
    rich.send.mockImplementation(async (a: { beforeSend: () => Promise<void>; onSent: (v: string) => void }) => { await a.beforeSend(); a.onSent(PLAN.visible); return PLAN.visible })
    await dispatchInboundToAiReply(ARGS)
    expect(sell.close).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'replied' })])
  })

  it('a chat that changed hands after the order closes it and sends nothing', async () => {
    goods.tap.mockImplementation(async () => { h.state.conv!.bot_paused = true; return PLAN })
    await dispatchInboundToAiReply(ARGS)
    expect(sell.close).toHaveBeenCalledWith('acct-1', PLAN)
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'skipped' })])
    expect(rich.send).not.toHaveBeenCalled()
  })

  it('a failed read of the tap never lets the model answer it', async () => {
    goods.read.mockResolvedValue({ data: null, error: { message: 'down' } })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(rich.send).not.toHaveBeenCalled()
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'error', reason: 'dispatch_failed' })])
  })
})
