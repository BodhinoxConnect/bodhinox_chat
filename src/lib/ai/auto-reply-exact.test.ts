import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_HANDOFF_RULES, emptyAgentProfile, type HandoffRules } from './agent-profile'

// ie-h: where an exact answer sits in the reply pipeline. exact-answers.ts and the matching are real; the workspace's
// stored pairs are h.pairs, the only thing the tenant transaction's $queryRaw returns.
const h = vi.hoisted(() => ({
  profile: vi.fn(), context: vi.fn(), knowledge: vi.fn(), generateReply: vi.fn(), engineSendText: vi.fn(), recordReplyEvent: vi.fn(),
  reserveAi: vi.fn(), releaseAi: vi.fn(), settleAi: vi.fn(), pairs: vi.fn(), rpc: vi.fn(),
  typing: vi.fn(), order: [] as string[],
  state: { conv: {} as Record<string, unknown>, newest: 'wamid.1', update: null as Record<string, unknown> | null },
}))
vi.mock('@/lib/inbox/handoff-reminder', () => ({ alertHandoffUnassigned: vi.fn(async () => 'skipped') }))
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(), planIncludes: async () => true }))
vi.mock('./config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', model: 'm', systemPrompt: null, isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 10, handoffAgentId: 'boss' }),
  aiUnavailableReason: async () => null,
}))
vi.mock('./context', () => ({ buildConversationContext: h.context }))
vi.mock('./knowledge', async (original) => ({ ...(await original<typeof import('./knowledge')>()), retrieveKnowledgeScored: h.knowledge }))
vi.mock('./customer-context', () => ({ loadCustomerContext: async () => null }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ promptCharsOf: () => 0, usageLog: () => ({ totalTokens: 0 }) }))
vi.mock('./budget', () => ({ reserveAi: h.reserveAi, settleAi: h.settleAi, failAi: async () => {}, releaseAi: h.releaseAi, chatTokenEstimate: () => 1, AiWorkspaceCapError: class extends Error {} }))
vi.mock('./unanswered', () => ({ recordUnanswered: async () => ({}) }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: async () => true }))
vi.mock('./agent-profile', async (original) => ({
  ...(await original<typeof import('./agent-profile')>()), loadAgentProfileTx: h.profile, loadReplyContextTokens: async () => null,
}))
vi.mock('./agents', async (original) => ({ ...(await original<typeof import('./agents')>()), pickAgent: async () => ({ kind: 'legacy' }) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: h.pairs }) }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: async () => ({ phoneNumberId: 'p', accessToken: 't' }),
  conversationNumberDisconnected: async () => false,
  conversationNumberOnPhoneApp: async () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTypingIndicator: h.typing, MetaApiError: class MetaApiError extends Error { httpStatus = 400 } }))
vi.mock('./admin-client', () => ({
  databaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'messages') {
        const chain = { select: () => chain, eq: () => chain, is: () => chain, in: () => chain, order: () => chain, limit: () => chain,
          maybeSingle: async () => ({ data: { message_id: h.state.newest, content_type: 'text', content_text: 'x' }, error: null }) }
        return chain
      }
      const filters: [string, unknown][] = []
      let payload: Record<string, unknown> | undefined
      const matches = () => filters.every(([k, v]) => !(k in h.state.conv) || h.state.conv[k] === v)
      const filter = (k: string, v: unknown) => { filters.push([k, v]); return chain }
      const chain = {
        select: () => chain, gt: () => chain, eq: filter, is: filter,
        maybeSingle: async () => ({ data: { ...h.state.conv }, error: null }),
        update: (v: Record<string, unknown>) => { payload = v; return chain },
        then: (resolve: (v: unknown) => unknown) => {
          if (payload && matches()) { h.state.update = payload; Object.assign(h.state.conv, payload); h.order.push('pause') }
          return Promise.resolve({ error: null }).then(resolve)
        },
      }
      return chain
    },
    rpc: h.rpc,
  }),
}))

import { PlanLimitError } from '@/lib/billing/entitlements'
import { dispatchInboundToAiReply } from './auto-reply'

type Send = { beforeSend: () => Promise<void>; onSent?: () => void }
const run = () => dispatchInboundToAiReply({
  accountId: 'acct-1', conversationId: '11111111-1111-4111-8111-111111111111', contactId: '22222222-2222-4222-8222-222222222222',
  configOwnerUserId: '33333333-3333-4333-8333-333333333333', inboundMessageId: 'wamid.1', routingChecked: true,
})
const RESERVATION = { reservation: true }
const ANSWER = '**We are open 9 to 5**, every day.'
const PAIR = { source_id: 's1', document_id: 'd1', alt_questions: ['When do you open'], content: `Question: What are your timings\nAnswer: ${ANSWER}` }
const setRules = (over: Partial<HandoffRules>) => h.profile.mockResolvedValue({ ...emptyAgentProfile(), handoff_rules: { ...DEFAULT_HANDOFF_RULES, ...over } })
const ask = (...turns: string[]) => h.context.mockResolvedValue(turns.map((content) => ({ role: 'user', content })))
const last = () => h.recordReplyEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>
const sent = () => h.engineSendText.mock.calls.map(([a]) => (a as { text: string }).text)

beforeEach(async () => {
  vi.clearAllMocks()
  ;(await import('@/lib/rate-limit')).__resetRateLimitForTests()
  vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', 'true')
  h.order.length = 0
  h.state.conv = {
    last_customer_message_at: new Date().toISOString(), bot_paused: false, assigned_agent_id: null, ai_autoreply_disabled: false,
    ai_reply_count: 0, channel: 'whatsapp',
  }
  h.state.newest = 'wamid.1'
  h.state.update = null
  setRules({})
  ask('What are your timings?')
  h.pairs.mockReset().mockResolvedValue([PAIR])
  h.rpc.mockReset().mockResolvedValue({ data: true, error: null })
  h.reserveAi.mockReset().mockResolvedValue(RESERVATION)
  h.knowledge.mockResolvedValue({ chunks: [], retrieval: null, citations: [] })
  h.generateReply.mockResolvedValue({ text: 'A model answer.', handoff: false, usage: null })
  h.engineSendText.mockReset().mockImplementation(async (a: Send) => { await a.beforeSend(); a.onSent?.(); return {} })
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('a message that matches', () => {
  it('gets the stored answer word for word, with no search, model call or credit', async () => {
    ask('hi', 'when do you OPEN?')
    await run()
    expect(sent()).toEqual([ANSWER])
    expect(h.knowledge).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.releaseAi).toHaveBeenCalledExactlyOnceWith(RESERVATION)
    expect(h.settleAi).not.toHaveBeenCalled()
    expect(h.recordReplyEvent).toHaveBeenCalledOnce()
    expect(last()).toMatchObject({ outcome: 'replied', reason: 'exact_answer', replyText: ANSWER, confidence: 1, sources: [{ document_id: 'd1', title: 'What are your timings' }] })
    expect(last().provider).toBeUndefined()
  })

  it("marks the customer's message as read once, also when the model answers after all", async () => {
    h.typing.mockImplementation(async () => { expect(h.engineSendText).not.toHaveBeenCalled() })
    await run()
    expect(h.typing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'wamid.1' }))
    h.typing.mockReset().mockRejectedValue(new Error('meta'))
    h.pairs.mockResolvedValue([{ ...PAIR, content: `Question: What are your timings\nAnswer: ${'x'.repeat(4097)}` }])
    await run()
    expect(h.typing).toHaveBeenCalledOnce()
    expect(sent()).toEqual([ANSWER, 'A model answer.'])
  })

  it('switch off: the pairs are never read and the model answers', async () => {
    vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', '')
    await run()
    expect(h.pairs).not.toHaveBeenCalled()
    expect(sent()).toEqual(['A model answer.'])
    expect(h.settleAi).toHaveBeenCalledOnce()
    expect(last()).toMatchObject({ outcome: 'replied', reason: 'answered', sources: [] })
  })

  it('a send that failed after Meta accepted it is recorded as sent; an unclear one as an error, never followed by a second message', async () => {
    h.engineSendText.mockImplementationOnce(async (a: Send) => { a.onSent?.(); throw new Error('not stored') })
    await run()
    expect(last()).toMatchObject({ outcome: 'replied', reason: 'exact_answer', replyText: ANSWER })
    h.engineSendText.mockRejectedValueOnce(new Error('timeout'))
    await run()
    expect(last()).toMatchObject({ outcome: 'error', reason: 'dispatch_failed' })
    expect(h.engineSendText).toHaveBeenCalledTimes(2)
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it("a person takes the chat at the sender's last check: skipped as stale", async () => {
    h.engineSendText.mockImplementationOnce(async (a: Send) => { h.state.conv.assigned_agent_id = 'human'; await a.beforeSend() })
    await run()
    expect(last()).toMatchObject({ outcome: 'skipped', reason: 'stale' })
  })
  it('the last reply slot is gone: nothing is sent', async () => {
    h.rpc.mockResolvedValue({ data: false, error: null })
    await run()
    expect(sent()).toEqual([])
    expect(last()).toMatchObject({ outcome: 'skipped', reason: 'slot_lost' })
  })
  it('an answer the channel cannot carry is left to the model, with the pair as context', async () => {
    const long = 'x'.repeat(4097)
    h.pairs.mockResolvedValue([{ ...PAIR, content: `Question: What are your timings\nAnswer: ${long}` }])
    await run()
    expect(sent()).toEqual(['A model answer.'])
    expect(h.releaseAi).not.toHaveBeenCalled()
    expect(last()).toMatchObject({ reason: 'answered', sources: [expect.objectContaining({ document_id: 'd1' })] })
  })
})

describe('the limits of an AI reply come first', () => {
  const SENSITIVE = 'I have chest pain, which medicine dosage should I take?'
  it.each([
    ['handed_off', 'sensitive_topic', () => { ask(SENSITIVE); h.pairs.mockResolvedValue([{ ...PAIR, alt_questions: [SENSITIVE] }]) }],
    ['handed_off', 'handoff_keyword', () => setRules({ keywords: ['timings'] })],
    ['handed_off', 'max_turns', () => { setRules({ max_turns_before_handoff: 1 }); h.state.conv.ai_reply_count = 1 }],
    ['skipped', 'reply_cap', () => { h.state.conv.ai_reply_count = 10 }],
    ['skipped', 'plan_ai_limit', () => h.reserveAi.mockRejectedValue(new PlanLimitError('used up'))],
  ])('%s / %s', async (outcome, reason, arrange) => {
    arrange()
    await run()
    expect(last()).toMatchObject({ outcome, reason })
    expect(sent()).toEqual([])
    expect(h.pairs).not.toHaveBeenCalled()
  })
  it('the account rate limit', async () => {
    for (let i = 0; i < 30; i++) await run()
    h.engineSendText.mockClear()
    await run()
    expect(last()).toMatchObject({ outcome: 'skipped', reason: 'rate_limited' })
    expect(sent()).toEqual([])
  })
})

describe('several messages since the last reply', () => {
  it('an older question outside the newest three still counts: the model answers everything', async () => {
    ask('my order arrived broken', 'hi', 'please', 'what are your timings')
    await run()
    expect(sent()).toEqual(['A model answer.'])
    ask('hello', 'hi', 'please', 'what are your timings')
    await run()
    expect(sent()).toEqual(['A model answer.', ANSWER])
  })
})

describe('"hand off when nothing in knowledge matched"', () => {
  beforeEach(() => setRules({ on_no_knowledge: true }))
  it('a matched pair that cannot be sent as written counts as knowledge', async () => {
    h.pairs.mockResolvedValue([{ ...PAIR, content: `Question: What are your timings\nAnswer: ${'x'.repeat(4097)}` }])
    await run()
    expect(sent()).toEqual(['A model answer.'])
  })
  it('a near pair does not', async () => {
    ask('What are your prices?')
    await run()
    expect(sent()).toEqual([])
    expect(last()).toMatchObject({ outcome: 'handed_off', reason: 'no_knowledge' })
  })
})

describe('a near miss', () => {
  it('is answered by the model, which gets the pair as context and lists it as a source', async () => {
    ask('What are your prices?')
    await run()
    const { systemPrompt } = h.generateReply.mock.calls[0][0] as { systemPrompt: string }
    expect(systemPrompt).toContain('What are your timings')
    expect(systemPrompt).toContain(ANSWER)
    expect(sent()).toEqual(['A model answer.'])
    expect(last()).toMatchObject({ outcome: 'replied', reason: 'answered', sources: [expect.objectContaining({ document_id: 'd1' })] })
    expect(h.settleAi).toHaveBeenCalledOnce()
  })
  it('a failed read of the pairs costs nothing: the model answers', async () => {
    h.pairs.mockRejectedValue(new Error('db'))
    await run()
    expect(sent()).toEqual(['A model answer.'])
  })
})
