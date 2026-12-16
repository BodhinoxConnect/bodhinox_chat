// Instagram AI Phase 3: the answering agent's quick replies ride on its
// Instagram answer (never on a holding or handoff message, never when the
// reply was a skip), and a best-effort "typing..." goes out before the model
// call without ever holding up or failing the reply.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiConfig } from './types'
import { InstagramError } from '@/lib/instagram/errors'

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
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  conversationNumberDisconnected: vi.fn(),
  sendTypingIndicator: vi.fn(),
  recordReplyEvent: vi.fn(),
  ready: vi.fn(),
  prepare: vi.fn(),
  send: vi.fn(),
  typing: vi.fn(),
  pick: { kind: 'legacy' } as Record<string, unknown>,
  conv: null as Record<string, unknown> | null,
  rpcCalls: [] as string[],
  updates: [] as Record<string, unknown>[],
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig, aiUnavailableReason: h.aiUnavailableReason }))
vi.mock('./context', () => ({ buildConversationContext: async () => [{ role: 'user', content: 'Where is my order 4411?' }] }))
vi.mock('./knowledge', () => ({ retrieveKnowledgeScored: async () => ({ chunks: [], retrieval: null }) }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
// The answering agent comes from h.pick (auto-reply-agent.test.ts covers agent selection).
vi.mock('./agents', async (importOriginal) => ({ ...(await importOriginal<typeof import('./agents')>()), pickAgent: async () => h.pick }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: h.recordDailySkip }))
vi.mock('./budget', () => ({ reserveAi: async () => ({}), settleAi: async () => {}, failAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: vi.fn(),
  conversationNumberDisconnected: h.conversationNumberDisconnected,
  conversationNumberOnPhoneApp: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTypingIndicator: h.sendTypingIndicator }))
vi.mock('./instagram-send', () => ({
  assertInstagramAiReady: h.ready,
  prepareInstagramAiReply: h.prepare,
  sendInstagramAiReply: h.send,
  sendInstagramAiTyping: h.typing,
  instagramRefusalCode: (error: unknown) => (error instanceof InstagramError ? error.code : null),
}))
vi.mock('./admin-client', () => ({
  databaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      Object.assign(chain, {
        select: () => chain, eq: () => chain, in: () => chain, order: () => chain, limit: () => chain, is: () => chain, gt: () => chain,
        update: (value: Record<string, unknown>) => { h.updates.push(value); return chain },
        maybeSingle: async () => ({
          data: table === 'messages' ? { message_id: 'mid.in-1' } : h.conv ? { ...h.conv } : null,
          error: null,
        }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      })
      return chain
    },
    rpc: async (name: string) => { h.rpcCalls.push(name); return { data: true, error: null } },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', configOwnerUserId: 'user-1', inboundMessageId: 'mid.in-1', routingChecked: true }
const config = (overrides: Partial<AiConfig> = {}): AiConfig => ({
  provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k', systemPrompt: null, isActive: true,
  autoReplyEnabled: true, instagramAutoReplyEnabled: true, autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null,
  ...overrides,
})
const TARGET = { accountId: 'acct-1', conversationId: 'conv-1', igsid: '900001' }
const AGENT = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Maya', role: 'sales', instructions: 'Sell shoes', tone: null,
  channels: ['instagram'], hours: { mode: 'always', from: null, to: null },
  handoff_rules: { keywords: [], on_low_confidence: false, confidence_threshold: 0, max_turns_before_handoff: 0 },
  instagram_quick_replies: ['See prices', 'Book a visit', 'Talk to us'],
  enabled: true, is_default: false, position: 0, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
}
const reasons = () => h.recordReplyEvent.mock.calls.map(([event]) => `${event.outcome}:${event.reason}`)

beforeEach(() => {
  vi.clearAllMocks()
  h.rpcCalls = []
  h.updates = []
  h.conv = {
    channel: 'instagram', assigned_agent_id: null, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 0,
    last_customer_message_at: new Date().toISOString(),
  }
  h.loadAiConfig.mockResolvedValue(config())
  h.generateReply.mockResolvedValue({ text: 'It ships tomorrow.', handoff: false })
  h.ready.mockResolvedValue(TARGET)
  h.typing.mockResolvedValue(true)
  h.pick = { kind: 'agent', agent: AGENT }
  h.prepare.mockImplementation(async (_a: string, _c: string, text: string) => ({ text }))
  h.send.mockImplementation(async (_prepared: unknown, options: { onSent?: () => void }) => { options.onSent?.(); return { whatsapp_message_id: 'mid.out-1' } })
})

describe('Instagram quick replies under AI answers', () => {
  it("attaches the answering agent's own buttons to its answer", async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).toHaveBeenCalledTimes(1)
    expect(h.prepare).toHaveBeenCalledWith('acct-1', 'conv-1', 'It ships tomorrow.', { quickReplies: ['See prices', 'Book a visit', 'Talk to us'] })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('sends no buttons for the legacy agent (no agent row)', async () => {
    h.pick = { kind: 'legacy' }
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).toHaveBeenCalledWith('acct-1', 'conv-1', 'It ships tomorrow.', { quickReplies: [] })
  })

  it('never attaches them when the model hands off', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(reasons()[0]).toMatch(/^handed_off:/)
  })

  it('never attaches them on a holding message after a model failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(new Error('provider down'))
    await dispatchInboundToAiReply(ARGS)
    // Phase 1's holding message goes out on Instagram, without the agent's buttons.
    expect(h.prepare).toHaveBeenCalledTimes(1)
    expect(h.prepare.mock.calls[0][2]).not.toBe('It ships tomorrow.')
    const withButtons = h.prepare.mock.calls.filter((call) => (call[3] as { quickReplies?: string[] } | undefined)?.quickReplies?.length)
    expect(withButtons).toEqual([])
    vi.mocked(console.error).mockRestore()
  })

  it('sends nothing (and no buttons) when the reply is a skip', async () => {
    h.ready.mockRejectedValueOnce(new InstagramError('instagram_window_closed'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['skipped:stale'])
  })
})

describe('the Instagram typing indicator', () => {
  it('fires once before the model call', async () => {
    const order: string[] = []
    h.typing.mockImplementation(async () => { order.push('typing'); return true })
    h.generateReply.mockImplementation(async () => { order.push('model'); return { text: 'It ships tomorrow.', handoff: false } })
    await dispatchInboundToAiReply(ARGS)
    expect(h.typing).toHaveBeenCalledTimes(1)
    expect(h.typing).toHaveBeenCalledWith(TARGET)
    expect(order).toEqual(['typing', 'model'])
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('never holds up the reply: a typing call that never answers still lets the answer go', async () => {
    h.typing.mockImplementation(() => new Promise(() => {}))
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('a failed typing call is ignored', async () => {
    h.typing.mockResolvedValue(false)
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(reasons()).toEqual(['replied:answered'])
  })

  it.each(['instagram_window_closed', 'instagram_account_disconnected'] as const)('is not sent when the check refuses (%s)', async (code) => {
    h.ready.mockRejectedValueOnce(new InstagramError(code))
    await dispatchInboundToAiReply(ARGS)
    expect(h.typing).not.toHaveBeenCalled()
  })

  it('is not sent for a handoff keyword (no model call)', async () => {
    h.pick = { kind: 'agent', agent: { ...AGENT, handoff_rules: { ...AGENT.handoff_rules, keywords: ['order'] } } }
    await dispatchInboundToAiReply(ARGS)
    expect(h.typing).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })
})
