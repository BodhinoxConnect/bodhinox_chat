// v1.5-b: who decides on a written-out voice note, and in which order. SQL and the real senders: voice-follow-up.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UncertainDispatchError } from '@/lib/jobs/dispatch'

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null, done: undefined as { result: unknown } | undefined, available: true, stages: [] as string[], uncertain: null as string | null,
  flow: vi.fn(), keyword: vi.fn(), ai: vi.fn(), unreadable: vi.fn(), pick: vi.fn(), mark: vi.fn(), lifecycle: vi.fn(), away: vi.fn(), sensitive: vi.fn(),
}))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => (h.row ? [h.row] : []) }) }))
vi.mock('./transcribe/repo', () => ({ transcriptsAvailable: async () => h.available }))
vi.mock('@/lib/contacts/channel-consent', async (original) => {
  const actual = await original<typeof import('@/lib/contacts/channel-consent')>()
  return { ...actual, workerConsentSettings: async () => actual.DEFAULT_CONSENT_SETTINGS }
})
vi.mock('@/lib/whatsapp/ingest', () => ({ runInboundStage: async (_a: string, _m: string, name: string, action: () => unknown) => {
  h.stages.push(name)
  if (h.uncertain === name) throw new UncertainDispatchError()
  return action()
}, completedInboundStage: async (_a: string, _m: string, name: string) => (name === 'voice_ai' ? h.done : undefined) }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow }))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: h.keyword }))
vi.mock('./auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: h.unreadable }))
vi.mock('./agents', () => ({ pickAgent: h.pick }))
vi.mock('./route-to-staff', () => ({ routeSensitiveInbound: h.sensitive }))
vi.mock('./voice-transcripts', () => ({ markForAiReply: h.mark }))
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }))
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }))

import { handleVoiceFollowUpJob, voiceOutcome, type VoiceState } from './voice-follow-up'

const ID = '00000000-0000-4000-8000-000000000001'
const SECRET = 'my card is 4111 1111'
const payload = { conversationId: ID, messageId: ID, inboundMessageId: 'wamid.v', configOwnerUserId: ID, requireHandoffOnUnavailable: false }
const row = (over: Record<string, unknown> = {}) => ({
  created_at: new Date(), deleted: false, channel: 'whatsapp', contact_id: ID, status: 'open', spam_at: null, blocked_at: null, instagram_opted_out_at: null,
  assigned: false, bot_paused: false, bot_paused_until: null, newer_typed: false, newer_voice: false, newer_stories: null, newer_team: false, newer_any: false,
  transcript_status: 'ready', text: `${SECRET}.`, ...over,
})
const run = () => handleVoiceFollowUpJob(ID, payload)
let logs: string[]

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(h, { row: row(), done: undefined, available: true, stages: [], uncertain: null })
  vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true')
  vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true')
  h.flow.mockResolvedValue({ consumed: false })
  h.keyword.mockResolvedValue(false)
  h.pick.mockResolvedValue({ kind: 'agent', agent: { answer_voice_notes: true } })
  h.ai.mockResolvedValue('deferred')
  h.lifecycle.mockResolvedValue({ botOwned: false, botReplied: false })
  logs = []
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(JSON.stringify(args)) })
})
afterEach(() => {
  expect(logs.join('\n')).not.toContain('4111')
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('voiceOutcome', () => {
  const now = new Date('2026-12-17T12:00:00Z')
  const state = (over: Partial<VoiceState> = {}): VoiceState => ({
    receivedAt: new Date('2026-12-17T11:59:00Z'), deleted: false, channel: 'whatsapp', contactId: ID, status: 'open', spam: false, blocked: false, instagramOptedOut: false,
    assigned: false, paused: false, available: true, newerTyped: false, newerVoice: false, newerTeam: false, newerAny: false, transcriptStatus: 'ready', spoken: 'price', ...over,
  })
  it('is gone for a missing, blocked, spam, closed or day-old note', () => {
    expect(voiceOutcome(null, now)).toBe('gone')
    for (const over of [{ blocked: true }, { spam: true }, { status: 'closed' }, { receivedAt: new Date('2026-12-16T12:00:00Z') }]) expect(voiceOutcome(state(over), now)).toBe('gone')
  })
  it('tells a deleted note from one that is gone', () => {
    expect(voiceOutcome(state({ deleted: true }), now)).toBe('deleted')
    expect(voiceOutcome(state({ deleted: true, spam: true }), now)).toBe('gone')
  })
  it('stands down for a person, a pause, a newer message, an unsubscribed Instagram contact or a switch that went off', () => {
    for (const over of [{ assigned: true }, { paused: true }, { newerTyped: true }, { newerTeam: true }, { available: false }, { channel: 'instagram', instagramOptedOut: true }])
      expect(voiceOutcome(state(over), now)).toBe('stand_down')
    expect(voiceOutcome(state({ instagramOptedOut: true }), now)).toBe('ready')
  })
  it('is unreadable without usable text, and ready with it', () => {
    for (const transcriptStatus of ['pending', 'failed', 'empty', null, 'ready']) expect(voiceOutcome(state({ transcriptStatus, spoken: null }), now)).toBe('unreadable')
    expect(voiceOutcome(state(), now)).toBe('ready')
  })
})

describe('the follow-up job', () => {
  it('fails before the bots could answer: routed only on the last attempt', async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true')
    h.flow.mockRejectedValue(new Error('db down'))
    await expect(handleVoiceFollowUpJob(ID, payload, () => {}, false)).rejects.toThrow('db down')
    expect(h.lifecycle).not.toHaveBeenCalled()
    await expect(handleVoiceFollowUpJob(ID, payload, () => {}, true)).rejects.toThrow('db down')
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: ID, aiTurn: 'unanswered' }))
    expect(h.ai).not.toHaveBeenCalled()
    expect(h.away).not.toHaveBeenCalled()
  })

  it('is not routed on the last attempt when an earlier one ended the AI turn with an answer or left it to its own job, nor with the switch off', async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true')
    h.flow.mockRejectedValue(new Error('db down'))
    const last = () => expect(handleVoiceFollowUpJob(ID, payload, () => {}, true)).rejects.toThrow('db down')
    for (const result of ['answered', 'deferred']) { h.done = { result }; await last() }
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '')
    h.done = undefined
    await last()
    expect(h.lifecycle).not.toHaveBeenCalled()
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true')
    h.done = { result: 'failed' }
    await last()
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ aiTurn: 'unanswered' }))
  })

  it('asks keyword flows, then keyword automations, then the AI, and leaves the rest to its burst job', async () => {
    await run()
    expect(h.stages).toEqual(['voice_flow', 'voice_keyword', 'voice_ai', 'ai_route_staff'])
    expect(h.sensitive).toHaveBeenCalledExactlyOnceWith({ accountId: ID, conversationId: ID, contactId: ID, configOwnerUserId: ID, text: SECRET })
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ spoken: true, isFirstInboundMessage: false, message: { kind: 'text', text: SECRET, meta_message_id: 'wamid.v' } }))
    expect(h.keyword).toHaveBeenCalledWith({ accountId: ID, channel: 'whatsapp', triggerType: 'keyword_match', contactId: ID, context: { message_text: SECRET, conversation_id: ID } })
    expect(h.mark).toHaveBeenCalledExactlyOnceWith(ID, ID)
    expect(h.ai).toHaveBeenCalledExactlyOnceWith({ accountId: ID, conversationId: ID, contactId: ID, configOwnerUserId: ID, inboundMessageId: 'wamid.v', inboundRowId: ID,
      routingChecked: true, requireHandoffOnUnavailable: false, waitForBurst: true, onRecorded: expect.any(Function) })
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith({ accountId: ID, conversationId: ID, contactId: ID, messageId: ID, text: SECRET, aiTurn: 'deferred' })
    expect(h.away).not.toHaveBeenCalled()
  })

  it('stops at the first that takes it', async () => {
    h.flow.mockResolvedValueOnce({ consumed: true })
    await run()
    expect(h.stages).toEqual(['voice_flow', 'away_message', 'ai_route_staff'])
    // Taken like a typed message: an AI answer waiting for an earlier text stands down.
    expect(h.mark).toHaveBeenCalledExactlyOnceWith(ID, ID, { answered: true })
    h.stages = []
    h.keyword.mockResolvedValueOnce(true)
    await run()
    expect(h.stages).toEqual(['voice_flow', 'voice_keyword', 'away_message', 'ai_route_staff'])
    expect(h.ai).not.toHaveBeenCalled()
    expect(h.mark).toHaveBeenCalledTimes(2)
    expect(h.mark).toHaveBeenLastCalledWith(ID, ID, { answered: true })
  })

  it.each([
    ['an agent without the switch', { kind: 'agent', agent: { answer_voice_notes: false } }],
    ['a workspace without agents', { kind: 'legacy' }],
  ])('%s is logged as before and never asked', async (_name, pick) => {
    h.pick.mockResolvedValue(pick)
    await run()
    expect(h.stages).toEqual(['voice_flow', 'voice_keyword', 'ai_media_skip', 'away_message', 'ai_route_staff'])
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ aiTurn: 'unanswered' }))
    expect(h.unreadable.mock.calls[0]).toHaveLength(1)
    expect(h.mark).not.toHaveBeenCalled()
    expect(h.ai).not.toHaveBeenCalled()
  })

  it('leaves a note without words to a person: log, routing, away message', async () => {
    h.row = row({ transcript_status: 'pending', text: null })
    await run()
    expect(h.stages).toEqual(['ai_media_skip', 'away_message'])
    expect(h.unreadable).toHaveBeenCalledWith(expect.objectContaining({ inboundMessageId: 'wamid.v' }), 'voice_unreadable')
    expect(h.lifecycle).toHaveBeenCalledWith({ accountId: ID, conversationId: ID, contactId: ID, messageId: ID, text: '', aiTurn: 'unanswered' })
    expect(h.sensitive).not.toHaveBeenCalled()
  })

  it.each([
    ['replied', undefined, ['away_message']],
    ['error', 'unanswered', []],
    ['skipped', 'unanswered', ['away_message']],
  ])('an AI turn without the burst wait that ended %s routes as %s', async (outcome, aiTurn, after) => {
    h.ai.mockImplementationOnce(async (args: { onRecorded: (o: string) => void }) => { args.onRecorded(outcome) })
    await run()
    expect(h.lifecycle.mock.calls[0][0].aiTurn).toBe(aiTurn)
    expect(h.stages).toEqual(['voice_flow', 'voice_keyword', 'voice_ai', ...after, 'ai_route_staff'])
  })

  it('a deleted note gets no bot and no away message, but its chat is routed', async () => {
    h.row = row({ deleted: true })
    await run()
    expect(h.stages).toEqual([])
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '', aiTurn: 'unanswered' }))
  })

  it.each([
    ['a person has the chat', { assigned: true }, []],
    ['the team wrote', { newer_team: true, newer_any: true }, []],
    ['a newer text came', { newer_typed: true, newer_any: true }, ['ai_media_skip', 'ai_route_staff']],
    ['the bot is paused', { bot_paused: true }, ['away_message']],
  ])('no bot runs when %s, and the chat is still routed', async (_name, over, stages) => {
    h.row = row(over)
    await run()
    expect(h.stages).toEqual(stages)
    expect(h.lifecycle).toHaveBeenCalledOnce()
    expect(h.flow).not.toHaveBeenCalled()
    if ('newer_typed' in over) expect(h.unreadable).toHaveBeenCalledWith(expect.anything(), 'voice_superseded')
  })

  it.each([
    ['without words', { text: null, newer_voice: true }, []],
    ['with words the AI reads in its answer to the newer one', { newer_voice: true }, [undefined]],
  ])('a late note %s leaves the chat to the turn of a newer voice note', async (_name, over, ai) => {
    h.ai.mockResolvedValue(undefined)
    h.row = row({ newer_any: true, ...over })
    await run()
    expect(h.lifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ aiTurn: 'superseded' }))
    expect(h.away).not.toHaveBeenCalled()
    expect(h.ai).toHaveBeenCalledTimes(ai.length)
  })

  it('an emoji reaction to a story is not a newer message; words typed into a story reply are', async () => {
    h.row = row({ channel: 'instagram', newer_any: true, newer_stories: ['\u{1F525}\u{1F525}', null] })
    await run()
    expect(h.stages).toEqual(['voice_flow', 'voice_keyword', 'voice_ai', 'ai_route_staff'])
    h.stages = []
    h.row = row({ channel: 'instagram', newer_any: true, newer_stories: ['\u{1F525}', 'price?'] })
    await run()
    expect(h.stages).toEqual(['ai_media_skip', 'ai_route_staff'])
    expect(h.lifecycle).toHaveBeenLastCalledWith(expect.objectContaining({ aiTurn: 'superseded' }))
  })

  it('still routes after the switch went off, and no away message follows a bot reply', async () => {
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', '')
    h.lifecycle.mockResolvedValueOnce({ botOwned: false, botReplied: true })
    await run()
    expect(h.stages).toEqual([])
    expect(h.lifecycle).toHaveBeenCalledOnce()
  })

  it('does nothing for a note that is gone or a payload it does not know', async () => {
    h.row = null
    await run()
    await handleVoiceFollowUpJob(ID, { messageId: ID })
    expect(h.stages).toEqual([])
    expect(h.lifecycle).not.toHaveBeenCalled()
  })

  it('routes the chat and still ends in Needs review when a send is unclear; another error retries without routing', async () => {
    h.uncertain = 'voice_flow'
    await expect(run()).rejects.toBeInstanceOf(UncertainDispatchError)
    expect(h.lifecycle).toHaveBeenCalledOnce()
    expect(h.ai).not.toHaveBeenCalled()
    expect(h.mark).toHaveBeenCalledExactlyOnceWith(ID, ID, { answered: true })
    h.uncertain = 'ai_media_skip'
    h.row = row({ text: null })
    await expect(run()).rejects.toBeInstanceOf(UncertainDispatchError)
    expect(h.lifecycle).toHaveBeenCalledTimes(2)
    h.row = row()
    h.uncertain = null
    h.pick.mockRejectedValueOnce(new Error('db down'))
    await expect(run()).rejects.toThrow('db down')
    expect(h.lifecycle).toHaveBeenCalledTimes(2)
    expect(h.away).not.toHaveBeenCalled()
  })
})
