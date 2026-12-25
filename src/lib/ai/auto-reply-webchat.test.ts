// v1.5-i: the inbox AI auto-reply on a website chat. Three switches decide (WEBCHAT_AI_ENABLED, the
// workspace switch, the widget's AI replies); the message length and the visitor/widget/daily limits
// stop before any AI credit or model call; the prompt has the public catalogue only, never the
// contact's orders or bookings; the reply is stored through the website chat sender, never a
// WhatsApp or Instagram send; and nothing logged carries the visitor's words.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiConfig } from './types'

vi.mock('@/lib/inbox/handoff-reminder', () => ({ alertHandoffUnassigned: vi.fn(async () => 'skipped') }))
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }))
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}))
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  recordDailySkip: vi.fn<(input: { reason: string }) => Promise<boolean>>(async () => true),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  sendTypingIndicator: vi.fn(),
  recordReplyEvent: vi.fn(),
  reserveAi: vi.fn(async () => ({})),
  ready: vi.fn(),
  send: vi.fn(),
  limit: vi.fn(),
  catalogue: vi.fn(async () => 'Products matching the visitor\'s message (price, stock, link):\n- Tee'),
  customer: vi.fn(),
  igSend: vi.fn(),
  question: 'Do you have the blue tee?',
  history: null as { role: 'user' | 'assistant'; content: string }[] | null,
  pick: { kind: 'legacy' } as Record<string, unknown>,
  conv: null as Record<string, unknown> | null,
  exact: vi.fn(),
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig, aiUnavailableReason: vi.fn(async () => null) }))
vi.mock('./context', () => ({ buildConversationContext: async () => h.history ?? [{ role: 'user', content: h.question }] }))
vi.mock('./knowledge', () => ({ retrieveKnowledgeScored: async () => ({ chunks: [], retrieval: null }) }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./agents', async (importOriginal) => ({ ...(await importOriginal<typeof import('./agents')>()), pickAgent: async () => h.pick }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: h.recordDailySkip }))
vi.mock('./budget', () => ({ reserveAi: h.reserveAi, settleAi: async () => {}, failAi: async () => {}, releaseAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('./customer-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./customer-context')>()),
  loadPublicCatalogueContext: h.catalogue, loadCustomerContextForReply: h.customer, loadCustomerContext: h.customer,
}))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }))
vi.mock('@/lib/whatsapp/ingest', () => ({ runInboundStage: async (_a: string, _m: string, _s: string, fn: () => Promise<unknown>) => fn() }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: vi.fn(),
  conversationNumberDisconnected: vi.fn(),
  conversationNumberOnPhoneApp: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTypingIndicator: h.sendTypingIndicator }))
vi.mock('./instagram-send', () => ({
  assertInstagramAiReady: h.igSend, prepareInstagramAiReply: h.igSend, sendInstagramAiReply: h.igSend, instagramRefusalCode: () => null,
}))
vi.mock('./exact-answers', async (importOriginal) => ({ ...(await importOriginal<typeof import('./exact-answers')>()), findExactAnswers: h.exact }))
vi.mock('@/lib/webchat/limits', () => ({ limitWebchatAi: h.limit }))
vi.mock('./webchat-send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./webchat-send')>()), webchatAiReady: h.ready, sendWebchatAiReply: h.send, webchatFlowRunActive: async () => false,
}))
vi.mock('./admin-client', () => ({
  databaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      Object.assign(chain, {
        select: () => chain, eq: () => chain, in: () => chain, order: () => chain, limit: () => chain, is: () => chain, gt: () => chain,
        update: () => chain,
        maybeSingle: async () => ({ data: table === 'messages' ? { message_id: 'wc_in-1' } : h.conv ? { ...h.conv } : null, error: null }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      })
      return chain
    },
    rpc: async () => ({ data: true, error: null }),
  }),
}))
vi.mock('./holding-message', () => ({ resolveHoldingMessage: vi.fn(async () => 'Thanks for waiting!') }))

import { enqueueJob } from '@/lib/jobs/queue'
import { AI_AUTO_REPLY_BURST_JOB, dispatchInboundToAiReply } from './auto-reply'
import { WEBCHAT_REPLY_RULE } from './agent-profile'
import { WebchatAiRefusal } from './webchat-send'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', configOwnerUserId: 'user-1', inboundMessageId: 'wc_in-1', routingChecked: true, requireHandoffOnUnavailable: false }
const config = (overrides: Partial<AiConfig> = {}): AiConfig => ({
  provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k', systemPrompt: null, isActive: true,
  autoReplyEnabled: false, instagramAutoReplyEnabled: false, webchatAutoReplyEnabled: true, autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null,
  ...overrides,
})
const reasons = () => h.recordReplyEvent.mock.calls.map(([event]) => `${event.outcome}:${event.reason}`)

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('WEBCHAT_ENABLED', 'true')
  vi.stubEnv('WEBCHAT_AI_ENABLED', 'true')
  h.question = 'Do you have the blue tee?'
  h.history = null
  h.pick = { kind: 'legacy' }
  h.conv = {
    channel: 'webchat', assigned_agent_id: null, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 0,
    last_customer_message_at: new Date().toISOString(),
  }
  h.loadAiConfig.mockResolvedValue(config())
  h.generateReply.mockResolvedValue({ text: 'Yes, in M and L.', handoff: false })
  h.ready.mockResolvedValue({ widgetId: 'widget-1', dailyCap: 200 })
  h.limit.mockResolvedValue(null)
  h.send.mockResolvedValue('sent')
  h.exact.mockResolvedValue(null)
})

describe('the website chat auto-reply (v1.5-i)', () => {
  it('stores one reply keyed by the visitor message, with the public catalogue and the website chat rule', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', text: 'Yes, in M and L.', key: 'ai:wc_in-1', beforeSend: expect.any(Function),
    }))
    expect(h.limit).toHaveBeenCalledWith('widget-1', 'conv-1', 200)
    expect(h.catalogue).toHaveBeenCalledWith('acct-1', expect.any(String))
    expect(h.customer).not.toHaveBeenCalled()
    const [{ systemPrompt }] = h.generateReply.mock.calls[0] as [{ systemPrompt: string }]
    expect(systemPrompt).toContain(WEBCHAT_REPLY_RULE)
    expect(systemPrompt).toContain('Products matching the visitor')
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.igSend).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('meters the visitor message under its own conversation: a browser-chosen id reused elsewhere is a new meter', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.reserveAi).toHaveBeenCalledWith('acct-1', 'inbound:webchat:conv-1:wc_in-1', expect.anything(), expect.anything())
    h.reserveAi.mockClear()
    await dispatchInboundToAiReply({ ...ARGS, conversationId: 'conv-2' })
    expect(h.reserveAi).toHaveBeenCalledWith('acct-1', 'inbound:webchat:conv-2:wc_in-1', expect.anything(), expect.anything())
  })

  it('two visitors whose browsers send the same message id get a job each, keyed by our own row ids', async () => {
    for (const [conversationId, inboundRowId] of [['conv-1', 'row-1'], ['conv-2', 'row-2']])
      expect(await dispatchInboundToAiReply({ ...ARGS, conversationId, inboundRowId, waitForBurst: true })).toBe('deferred')
    const calls = vi.mocked(enqueueJob).mock.calls
    expect(calls.map(([type]) => type)).toEqual([AI_AUTO_REPLY_BURST_JOB, AI_AUTO_REPLY_BURST_JOB])
    const keys = calls.map(([, , options]) => options?.dedupeKey)
    expect(keys).toEqual(['ai-autoreply-burst:row-1', 'ai-autoreply-burst:row-2'])
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('makes no model call with any of the three switches off', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', '')
    await dispatchInboundToAiReply(ARGS)
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true')
    h.loadAiConfig.mockResolvedValue(config({ webchatAutoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    h.loadAiConfig.mockResolvedValue(config())
    h.ready.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.reserveAi).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(h.recordDailySkip.mock.calls.map(([input]) => input.reason)).toEqual(['channel_off', 'channel_off', 'channel_off'])
  })

  it('the WhatsApp and Instagram switches never turn it on', async () => {
    h.loadAiConfig.mockResolvedValue(config({ autoReplyEnabled: true, instagramAutoReplyEnabled: true, webchatAutoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('a message over 1,000 characters is skipped before any AI credit', async () => {
    h.question = 'x'.repeat(1001)
    await dispatchInboundToAiReply(ARGS)
    expect(h.reserveAi).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['skipped:message_too_long'])
  })

  it('a visitor, widget or daily limit is skipped before any AI credit', async () => {
    h.limit.mockResolvedValue({ success: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.reserveAi).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    // Once per conversation per day, not one activity row per message.
    expect(reasons()).toEqual([])
    expect(h.recordDailySkip.mock.calls.map(([input]) => input.reason)).toEqual(['webchat_limit'])
  })

  it('long messages followed by a short "hi" are skipped: every turn since the last reply is measured', async () => {
    h.history = [
      { role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi! How can we help?' },
      { role: 'user', content: 'y'.repeat(900) }, { role: 'user', content: 'z'.repeat(900) }, { role: 'user', content: 'w'.repeat(900) },
      { role: 'user', content: 'hi' },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.reserveAi).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['skipped:message_too_long'])
  })

  it('earlier answered turns do not count toward the burst size', async () => {
    h.history = [
      { role: 'user', content: 'y'.repeat(900) }, { role: 'assistant', content: 'Sure.' },
      { role: 'user', content: 'z'.repeat(900) }, { role: 'assistant', content: 'Yes.' },
      { role: 'user', content: 'Do you have the blue tee?' },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('a turn no agent answers uses none of the visitor, widget or daily limits', async () => {
    h.pick = { kind: 'none' }
    await dispatchInboundToAiReply(ARGS)
    expect(h.limit).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['skipped:no_agent'])
  })

  it.each([['true', true], ['', false]])('an exact answer never goes out next to a flow, like the AI reply (WEBCHAT_FLOWS_ENABLED %j)', async (flows, refuseWhileFlowRuns) => {
    vi.stubEnv('WEBCHAT_FLOWS_ENABLED', flows)
    const pair = { sourceId: 's', documentId: 'd', question: 'Open?', alternates: [], answer: 'From 9 to 5.' }
    h.exact.mockResolvedValue({ match: { pair, score: 1 }, near: [] })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'From 9 to 5.', refuseWhileFlowRuns }))
  })

  it('a widget turned off between the model and the store sends nothing and is recorded', async () => {
    h.send.mockRejectedValue(new WebchatAiRefusal('widget_off'))
    await dispatchInboundToAiReply(ARGS)
    expect(reasons()).toEqual(['skipped:stale'])
  })

  it('logs no visitor text or reply', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    h.question = 'secret-visitor-words'
    h.generateReply.mockResolvedValue({ text: 'secret-reply-words', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    h.limit.mockResolvedValue({ success: false })
    await dispatchInboundToAiReply(ARGS)
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
    expect(logged).not.toContain('secret-visitor-words')
    expect(logged).not.toContain('secret-reply-words')
    for (const spy of spies) spy.mockRestore()
  })
})
