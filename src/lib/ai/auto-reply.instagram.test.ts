// Stage 2: the inbox AI auto-reply on an Instagram conversation. Its own
// switch (off by default) decides, never the WhatsApp one; the account and
// the 24-hour window are checked before any model call; the reply goes
// through the Instagram sender, never the WhatsApp one; refusals are skips
// with a reason code, and nothing logged carries customer content.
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
  enqueueJob: vi.fn(),
  latestMessageId: 'mid.in-1',
  conv: null as Record<string, unknown> | null,
  rpcCalls: [] as string[],
  updates: [] as Record<string, unknown>[],
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig, aiUnavailableReason: h.aiUnavailableReason }))
vi.mock('./context', () => ({ buildConversationContext: async () => [{ role: 'user', content: 'Where is my order 4411?' }] }))
vi.mock('./knowledge', () => ({ retrieveKnowledgeScored: async () => ({ chunks: [], retrieval: null }) }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
// No ai_agents rows: the legacy single agent answers (auto-reply-agent.test.ts covers agent selection).
vi.mock('./agents', async (importOriginal) => ({ ...(await importOriginal<typeof import('./agents')>()), pickAgent: async () => ({ kind: 'legacy' as const }) }))
vi.mock('./reply-events', () => ({ recordReplyEvent: h.recordReplyEvent, recordDailySkip: h.recordDailySkip }))
vi.mock('./budget', () => ({ reserveAi: async () => ({}), settleAi: async () => {}, failAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: h.enqueueJob }))
// The burst job's checkpoint and follow-ups (loaded on demand by handleAutoReplyBurstJob).
const burst = vi.hoisted(() => ({ stages: [] as string[], applyInboundLifecycle: vi.fn(), sendAwayMessage: vi.fn() }))
vi.mock('@/lib/whatsapp/ingest', () => ({
  runInboundStage: async (_accountId: string, _messageId: string, stage: string, fn: () => Promise<unknown>) => { burst.stages.push(stage); return fn() },
}))
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: burst.applyInboundLifecycle }))
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: burst.sendAwayMessage }))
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
          data: table === 'messages' ? { message_id: h.latestMessageId } : h.conv ? { ...h.conv } : null,
          error: null,
        }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      })
      return chain
    },
    rpc: async (name: string) => { h.rpcCalls.push(name); return { data: true, error: null } },
  }),
}))

// The workspace's own holding message (resolveHoldingMessage) is what goes to the customer.
const holding = vi.hoisted(() => ({ text: 'Thanks for waiting! Our team will reply here soon.' }))
vi.mock('./holding-message', () => ({ resolveHoldingMessage: vi.fn(async () => holding.text) }))
const AI_HOLDING_MESSAGE = holding.text

import { AI_AUTO_REPLY_BURST_JOB, dispatchInboundToAiReply, handleAutoReplyBurstJob, recordUnreadableInbound } from './auto-reply'
import { INSTAGRAM_REPLY_RULE } from './agent-profile'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1', configOwnerUserId: 'user-1', inboundMessageId: 'mid.in-1', routingChecked: true }
const config = (overrides: Partial<AiConfig> = {}): AiConfig => ({
  provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k', systemPrompt: null, isActive: true,
  autoReplyEnabled: true, instagramAutoReplyEnabled: true, autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null,
  ...overrides,
})
const reasons = () => h.recordReplyEvent.mock.calls.map(([event]) => `${event.outcome}:${event.reason}`)

beforeEach(() => {
  vi.clearAllMocks()
  h.rpcCalls = []
  h.updates = []
  h.latestMessageId = 'mid.in-1'
  burst.stages = []
  burst.applyInboundLifecycle.mockResolvedValue({})
  burst.sendAwayMessage.mockResolvedValue('sent')
  h.conv = {
    channel: 'instagram', assigned_agent_id: null, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 0,
    last_customer_message_at: new Date().toISOString(),
  }
  h.loadAiConfig.mockResolvedValue(config())
  h.generateReply.mockResolvedValue({ text: 'It ships tomorrow.', handoff: false })
  h.ready.mockResolvedValue(undefined)
  h.prepare.mockImplementation(async (_a: string, _c: string, text: string) => ({ text }))
  h.send.mockImplementation(async (_prepared: unknown, options: { onSent?: () => void }) => { options.onSent?.(); return { whatsapp_message_id: 'mid.out-1' } })
})

describe('the Instagram auto-reply', () => {
  it('answers through the Instagram sender, never the WhatsApp one, with no typing indicator', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.ready).toHaveBeenCalledWith('acct-1', 'conv-1')
    expect(h.prepare).toHaveBeenCalledWith('acct-1', 'conv-1', 'It ships tomorrow.', { quickReplies: [] })
    expect(h.send).toHaveBeenCalledWith({ text: 'It ships tomorrow.' }, expect.objectContaining({ beforeSend: expect.any(Function) }))
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.conversationNumberDisconnected).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('follows the Instagram switch, not the WhatsApp one (off by default)', async () => {
    h.loadAiConfig.mockResolvedValue(config({ instagramAutoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    h.loadAiConfig.mockResolvedValue(config({ instagramAutoReplyEnabled: undefined }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves a WhatsApp thread alone when only the Instagram switch is on', async () => {
    h.conv = { ...h.conv, channel: 'whatsapp' }
    h.loadAiConfig.mockResolvedValue(config({ autoReplyEnabled: false, instagramAutoReplyEnabled: true }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('skips a thread past its 24-hour window before any model call, with a reason code only', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.conv = { ...h.conv, last_customer_message_at: new Date(Date.now() - 25 * 3_600_000).toISOString() }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith('[ai auto-reply] skipped', { reason: 'instagram_window_closed' })
    info.mockRestore()
  })

  it.each([
    ['instagram_window_closed', 'skipped:stale'],
    ['instagram_account_disconnected', 'skipped:number_disconnected'],
    ['instagram_token_invalid', 'skipped:number_disconnected'],
  ] as const)('skips with a reason when the Instagram check refuses (%s), before the model', async (code, reason) => {
    h.ready.mockRejectedValueOnce(new InstagramError(code))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.rpcCalls).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
    expect(reasons()).toEqual([reason])
  })

  it('withholds an answer over the Instagram text limit and hands the thread to a person', async () => {
    h.prepare.mockRejectedValueOnce(new InstagramError('invalid_request'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).not.toHaveBeenCalled()
    expect(reasons()).toEqual(['handed_off:guard_blocked'])
    expect(h.updates.some((update) => update.bot_paused === true || update.ai_autoreply_disabled === true)).toBe(true)
  })

  it('never logs customer text or the reply', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    h.prepare.mockRejectedValueOnce(new InstagramError('instagram_window_closed'))
    await dispatchInboundToAiReply(ARGS)
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
    expect(logged).not.toContain('4411')
    expect(logged).not.toContain('ships tomorrow')
    for (const spy of spies) spy.mockRestore()
  })
})

describe('recordUnreadableInbound on Instagram', () => {
  it('records the media skip only when the Instagram switch is on', async () => {
    h.loadAiConfig.mockResolvedValue(config({ instagramAutoReplyEnabled: false }))
    await recordUnreadableInbound(ARGS)
    expect(h.recordReplyEvent).not.toHaveBeenCalled()
    h.loadAiConfig.mockResolvedValue(config())
    await recordUnreadableInbound(ARGS)
    expect(reasons()).toEqual(['skipped:media_only'])
  })
})

describe('Instagram reliability (Phase 1)', () => {
  const failModel = () => h.generateReply.mockRejectedValueOnce(Object.assign(new Error('provider down: Where is my order 4411?'), { name: 'AiError' }))
  const paused = () => h.updates.some((update) => update.bot_paused === true || update.ai_autoreply_disabled === true)

  it('tells the model the channel: plain text, at most 900 characters', async () => {
    await dispatchInboundToAiReply(ARGS)
    const [{ systemPrompt }] = h.generateReply.mock.calls[0] as [{ systemPrompt: string }]
    expect(systemPrompt).toContain(INSTAGRAM_REPLY_RULE)
  })

  it('cleans markdown out of the reply before it is checked and sent', async () => {
    h.generateReply.mockResolvedValue({ text: '## **Our hours**\n__Open__ every day, 9 to 9.\n\n\n\nSee you ~~soon~~!', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).toHaveBeenCalledWith('acct-1', 'conv-1', 'Our hours\nOpen every day, 9 to 9.\n\nSee you soon!', { quickReplies: [] })
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('on a model failure sends the holding message through the Instagram sender and hands the chat to a person', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    failModel()
    await dispatchInboundToAiReply(ARGS)
    expect(h.prepare).toHaveBeenCalledTimes(1)
    expect(h.prepare).toHaveBeenCalledWith('acct-1', 'conv-1', AI_HOLDING_MESSAGE)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith({ text: AI_HOLDING_MESSAGE }, expect.objectContaining({ beforeSend: expect.any(Function) }))
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(paused()).toBe(true)
    expect(reasons()).toEqual(['error:dispatch_failed'])
  })

  it('a window or account refusal of the holding message is a skip with a reason code, and the chat still goes to a person', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    failModel()
    h.prepare.mockRejectedValueOnce(new InstagramError('instagram_window_closed'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith('[ai auto-reply] holding message skipped', { reason: 'instagram_window_closed' })
    expect(paused()).toBe(true)
  })

  it('sends no holding message after the reply itself was sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Meta accepted the reply, then storing it failed: the customer has their answer.
    h.send.mockImplementationOnce(async (_prepared: unknown, options: { onSent?: () => void }) => { options.onSent?.(); throw new Error('store failed') })
    await dispatchInboundToAiReply(ARGS)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.prepare).not.toHaveBeenCalledWith('acct-1', 'conv-1', AI_HOLDING_MESSAGE)
    expect(reasons()).toEqual(['replied:answered'])
  })

  it('waits for the rest of a burst: one job is queued and nothing is generated yet', async () => {
    const result = await dispatchInboundToAiReply({ ...ARGS, inboundRowId: 'row-1', waitForBurst: true })
    expect(result).toBe('deferred')
    expect(h.enqueueJob).toHaveBeenCalledTimes(1)
    const [type, , options] = h.enqueueJob.mock.calls[0]
    expect(type).toBe(AI_AUTO_REPLY_BURST_JOB)
    expect(options).toMatchObject({ tenantId: 'acct-1', dedupeKey: 'ai-autoreply-burst:mid.in-1' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('the burst job answers once; a newer message drops it with no reply and no away message', async () => {
    const job = {
      conversationId: '11111111-1111-4111-8111-111111111111', contactId: '22222222-2222-4222-8222-222222222222',
      configOwnerUserId: '33333333-3333-4333-8333-333333333333', messageId: '44444444-4444-4444-8444-444444444444', inboundMessageId: 'mid.in-1',
    }
    await handleAutoReplyBurstJob('acct-1', job)
    expect(burst.stages).toEqual(['ai_reply_burst'])
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(burst.sendAwayMessage).not.toHaveBeenCalled()

    vi.clearAllMocks()
    h.latestMessageId = 'mid.newer'
    await handleAutoReplyBurstJob('acct-1', job)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
    expect(burst.sendAwayMessage).not.toHaveBeenCalled()
    expect(burst.applyInboundLifecycle).not.toHaveBeenCalled()
  })

  it('never logs customer text, the reply or the error message on the failure path', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    failModel()
    await dispatchInboundToAiReply(ARGS)
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
    expect(logged).not.toContain('4411')
    expect(logged).not.toContain('provider down')
    for (const spy of spies) spy.mockRestore()
  })
})
