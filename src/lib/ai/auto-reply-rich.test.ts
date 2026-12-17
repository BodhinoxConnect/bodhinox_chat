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
    rpc: () => Promise.resolve({ data: true, error: null }),
  }),
}))

const rich = vi.hoisted(() => ({ rows: [] as unknown[], send: vi.fn(), igSend: vi.fn(), igPrepare: vi.fn() }))
vi.mock('./reply-send', () => ({ sendWhatsAppReply: rich.send, TemplateConsentError: class extends Error {} }))
vi.mock('./instagram-send', () => ({
  assertInstagramAiReady: vi.fn(async () => {}), prepareInstagramAiReply: rich.igPrepare, sendInstagramAiReply: rich.igSend,
  sendInstagramAiTyping: vi.fn(async () => {}), instagramRefusalCode: () => null,
}))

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
