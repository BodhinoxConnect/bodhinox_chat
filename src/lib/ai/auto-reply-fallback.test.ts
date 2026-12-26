import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_HANDOFF_RULES, emptyAgentProfile, type HandoffRules } from './agent-profile'

// v1.5-c: which hand-overs send the agent's message, who gets the chat, and the order of both. handoff-message.ts is
// real up to dispatchOnce, whose intents are a map here.
const h = vi.hoisted(() => ({
  profile: vi.fn(),
  context: vi.fn(),
  knowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  resolveHandoffTarget: vi.fn(),
  recordReplyEvent: vi.fn(),
  sendAwayMessage: vi.fn(),
  applyInboundLifecycle: vi.fn(),
  stages: new Map<string, unknown>(),
  intents: new Map<string, 'accepted' | 'unknown' | 'failed'>(),
  order: [] as string[],
  state: { conv: {} as Record<string, unknown>, newest: 'wamid.1', update: null as Record<string, unknown> | null },
}))
vi.mock('@/lib/inbox/handoff-reminder', () => ({ alertHandoffUnassigned: vi.fn(async () => 'skipped') }))
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(), planIncludes: async () => true }))
vi.mock('./config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', model: 'm', systemPrompt: null, isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 10, handoffAgentId: 'boss' }),
  aiUnavailableReason: async () => null,
}))
vi.mock('./context', () => ({ buildConversationContext: h.context }))
vi.mock('./knowledge', () => ({ retrieveKnowledgeScored: h.knowledge }))
vi.mock('./customer-context', () => ({ loadCustomerContext: async () => null }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ promptCharsOf: () => 0, usageLog: () => ({ totalTokens: 0 }) }))
vi.mock('./budget', () => ({ reserveAi: async () => ({}), settleAi: async () => {}, failAi: async () => {}, releaseAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('./unanswered', () => ({ recordUnanswered: async () => ({}) }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: async () => true }))
vi.mock('./holding-message', () => ({ resolveHoldingMessage: async () => 'Workspace holding text.' }))
vi.mock('./handoff-target', () => ({ resolveHandoffTarget: h.resolveHandoffTarget }))
vi.mock('./agent-profile', async (original) => ({
  ...(await original<typeof import('./agent-profile')>()), loadAgentProfileTx: h.profile, loadReplyContextTokens: async () => null,
}))
vi.mock('./agents', async (original) => ({ ...(await original<typeof import('./agents')>()), pickAgent: async () => ({ kind: 'legacy' }) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: async () => { throw new Error('none') },
  conversationNumberDisconnected: async () => false,
  conversationNumberOnPhoneApp: async () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTypingIndicator: vi.fn(), MetaApiError: class MetaApiError extends Error { httpStatus = 400 } }))
vi.mock('@/lib/jobs/dispatch', () => {
  class UncertainDispatchError extends Error {}
  class NotDispatchedError extends Error {}
  return {
    UncertainDispatchError, NotDispatchedError,
    dispatchOnce: async (_a: string, key: string, send: () => Promise<unknown>) => {
      if (h.intents.get(key) === 'accepted') return {}
      if (h.intents.has(key)) throw new UncertainDispatchError()
      try {
        const result = await send()
        h.intents.set(key, 'accepted')
        return result
      } catch (error) {
        const refused = error instanceof NotDispatchedError
        h.intents.set(key, refused ? 'failed' : 'unknown')
        throw refused ? error : new UncertainDispatchError()
      }
    },
  }
})
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.applyInboundLifecycle }))
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.sendAwayMessage }))
vi.mock('@/lib/whatsapp/ingest', () => ({
  runInboundStage: async (_a: string, _m: string, stage: string, action: () => Promise<unknown>) => {
    if (h.stages.has(stage)) return h.stages.get(stage)
    // As stored: JSON.
    const result = JSON.parse(JSON.stringify((await action()) ?? null))
    h.stages.set(stage, result)
    return result
  },
}))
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
    rpc: async () => ({ data: true, error: null }),
  }),
}))

import { dispatchInboundToAiReply, handleAutoReplyBurstJob } from './auto-reply'

type Send = { beforeSend: () => Promise<void> }
const ids = {
  conversationId: '11111111-1111-4111-8111-111111111111', contactId: '22222222-2222-4222-8222-222222222222',
  configOwnerUserId: '33333333-3333-4333-8333-333333333333',
}
const job = { ...ids, messageId: '44444444-4444-4444-8444-444444444444', inboundMessageId: 'wamid.1' }
const onRecorded = vi.fn()
const run = () => dispatchInboundToAiReply({ accountId: 'acct-1', ...ids, inboundMessageId: 'wamid.1', routingChecked: true, onRecorded })
const OWN = { handoff_message_mode: 'custom', handoff_message: 'A colleague will reply.', handoff_to: 'person', handoff_user_id: 'p' } as const
const setRules = (over: Partial<HandoffRules>) =>
  h.profile.mockResolvedValue({ ...emptyAgentProfile(), handoff_rules: { ...DEFAULT_HANDOFF_RULES, ...OWN, ...over } })
const ask = (content: string) => h.context.mockResolvedValue([{ role: 'user', content }])
const resumeAi = () => Object.assign(h.state.conv, { bot_paused: false, ai_autoreply_disabled: false, assigned_agent_id: null })
const weak = { chunks: [{ id: 'c', content: 'Other.', document_id: 'd', title: 'D', source_url: null }], retrieval: { semanticDistances: [0.75] } }

beforeEach(async () => {
  vi.clearAllMocks()
  const { __resetRateLimitForTests } = await import('@/lib/rate-limit')
  __resetRateLimitForTests()
  vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', 'true')
  h.stages.clear()
  h.intents.clear()
  h.order.length = 0
  h.state.conv = {
    last_customer_message_at: new Date().toISOString(), bot_paused: false, assigned_agent_id: null, ai_autoreply_disabled: false,
    ai_reply_count: 0, channel: 'whatsapp',
  }
  h.state.newest = 'wamid.1'
  h.state.update = null
  setRules({})
  ask('Do you ship to Iceland?')
  h.knowledge.mockResolvedValue({ chunks: [], retrieval: null })
  h.generateReply.mockResolvedValue({ text: '', handoff: false, noAnswer: true, usage: null })
  h.engineSendText.mockReset().mockImplementation(async (a: Send) => { await a.beforeSend(); h.order.push('send'); return {} })
  h.resolveHandoffTarget.mockResolvedValue('person-1')
  h.sendAwayMessage.mockResolvedValue('sent')
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

const last = () => h.recordReplyEvent.mock.calls.at(-1)?.[0] as { outcome: string; reason: string }

describe('not-knowing hand-overs', () => {
  it.each([
    ['no_knowledge', () => setRules({ on_no_knowledge: true })],
    ['low_confidence', () => {
      setRules({ confidence_threshold: 0.9 })
      h.knowledge.mockResolvedValue(weak)
      h.generateReply.mockResolvedValue({ text: 'We do.', handoff: false, usage: null })
    }],
    ['no_answer', () => {}],
    ['empty_reply', () => h.generateReply.mockResolvedValue({ text: '', handoff: false, usage: null })],
    ['model_handoff', () => h.generateReply.mockResolvedValue({ text: '', handoff: true, usage: null })],
  ])('%s: exactly one message, then the pause with the chosen person', async (reason, arrange) => {
    arrange()
    await run()
    expect(last()).toMatchObject({ outcome: 'handed_off', reason })
    expect(h.order).toEqual(['send', 'pause'])
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: OWN.handoff_message, aiGenerated: true }))
    expect(h.state.update).toMatchObject({ bot_paused: true, ai_autoreply_disabled: true, assigned_agent_id: 'person-1' })
    expect(onRecorded).toHaveBeenCalledWith('handed_off', reason, true)
  })
})

describe('other hand-overs', () => {
  it.each([
    ['handoff_keyword', () => setRules({ keywords: ['iceland'] })],
    ['max_turns', () => { setRules({ max_turns_before_handoff: 1 }); h.state.conv.ai_reply_count = 1 }],
  ])('%s: silent, but the chosen person gets the chat', async (reason, arrange) => {
    arrange()
    await run()
    expect(last()).toMatchObject({ outcome: 'handed_off', reason })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.update).toMatchObject({ assigned_agent_id: 'person-1' })
    expect(onRecorded).toHaveBeenCalledWith('handed_off', reason, false)
  })

  it.each([
    ['sensitive_topic', () => ask('I have chest pain, which medicine dosage should I take?')],
    ['guard_blocked', () => h.generateReply.mockResolvedValue({ text: 'Your payment has been received.', handoff: false, usage: null })],
  ])('%s: a message only with the tick, and always the person of the AI settings', async (reason, arrange) => {
    arrange()
    await run()
    expect(last()).toMatchObject({ outcome: 'handed_off', reason })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.update).toMatchObject({ assigned_agent_id: 'boss' })
    resumeAi()
    setRules({ handoff_message_on_sensitive: true })
    await run()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: OWN.handoff_message }))
    expect(h.state.update).toMatchObject({ assigned_agent_id: 'boss' })
    expect(h.resolveHandoffTarget).not.toHaveBeenCalled()
  })
})

describe('races', () => {
  it('the customer writes during the send: still paused, because they were told a person will reply', async () => {
    h.engineSendText.mockImplementation(async (a: Send) => {
      await a.beforeSend()
      h.state.newest = 'wamid.2'
      h.state.conv.last_customer_message_at = new Date(Date.now() + 1000).toISOString()
    })
    await run()
    expect(h.state.update).toMatchObject({ bot_paused: true, assigned_agent_id: 'person-1' })
  })

  it.each([
    ['a person took the chat', () => { h.state.conv.assigned_agent_id = 'someone' }],
    ['a newer message came in', () => { h.state.newest = 'wamid.2' }],
    ['the chat went to Spam', () => { vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true'); h.state.conv.spam_at = new Date().toISOString() }],
  ])('%s before the send: no message and no pause', async (_label, happen) => {
    h.engineSendText.mockImplementation(async (a: Send) => { happen(); await a.beforeSend(); h.order.push('send') })
    await run()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.order).toEqual([])
  })

  it('an unclear send pauses the chat and is never repeated', async () => {
    h.engineSendText.mockImplementation(async (a: Send) => { await a.beforeSend(); throw new Error('timeout') })
    await run()
    expect(h.state.update).toMatchObject({ bot_paused: true, assigned_agent_id: 'person-1' })
    expect(onRecorded).toHaveBeenCalledWith('handed_off', 'no_answer', true)
    // The AI is switched on again and the same message is run once more.
    resumeAi()
    await run()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })
})

it('switch off: stored choices mean nothing', async () => {
  vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', '1')
  setRules({ handoff_message_on_sensitive: true })
  await run()
  expect(h.engineSendText).not.toHaveBeenCalled()
  expect(h.resolveHandoffTarget).not.toHaveBeenCalled()
  expect(h.state.update).toMatchObject({ assigned_agent_id: 'boss' })
  expect(onRecorded).toHaveBeenCalledWith('handed_off', 'no_answer', false)
})

describe('the burst job', () => {
  it('skips the away message after the hand-over message, also on a replay; the link and rules still get their turn', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true')
    h.resolveHandoffTarget.mockResolvedValue(null)
    await handleAutoReplyBurstJob('acct-1', job)
    await handleAutoReplyBurstJob('acct-1', job)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.sendAwayMessage).not.toHaveBeenCalled()
    expect(h.stages.get('ai_reply_burst')).toEqual({ outcome: 'handed_off', reason: 'no_answer', messaged: true })
    // v1.3-k: a chat left in the queue goes to the tracked link's person or the routing rules.
    expect(h.applyInboundLifecycle).toHaveBeenCalledWith(expect.objectContaining({ aiTurn: 'ended', messageId: job.messageId }))
  })

  it('a silent hand-over still sends it, with the stage result as before', async () => {
    setRules({ handoff_message_mode: undefined })
    await handleAutoReplyBurstJob('acct-1', job)
    expect(h.sendAwayMessage).toHaveBeenCalledTimes(1)
    expect(h.stages.get('ai_reply_burst')).toEqual({ outcome: 'handed_off', reason: 'no_answer' })
  })
})
