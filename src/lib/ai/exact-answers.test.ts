import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The database, the credit meter and the three senders are mocks; matching and the checks before a send are real.
const h = vi.hoisted(() => ({
  query: vi.fn(), releaseAi: vi.fn(), sendWhatsApp: vi.fn(), sendWebchat: vi.fn(), rpc: vi.fn(),
  prepare: vi.fn(), sendInstagram: vi.fn(), order: [] as string[],
}))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: h.query }) }))
vi.mock('./budget', () => ({ releaseAi: h.releaseAi }))
vi.mock('./reply-send', () => ({ sendWhatsAppReply: h.sendWhatsApp }))
vi.mock('./webchat-send', () => {
  class WebchatAiRefusal extends Error { constructor(readonly code: string) { super(code) } }
  return { sendWebchatAiReply: h.sendWebchat, WebchatAiRefusal }
})

import { quotedKnowledge } from './agent-profile'
import { assessConfidence } from './confidence'
import { deliverExactAnswer, findExactAnswers, quotedWithExact } from './exact-answers'
import type { ScoredPair } from './exact-match'
import type { ScoredKnowledge } from './knowledge'
import { WebchatAiRefusal } from './webchat-send'

const row = { source_id: 's1', document_id: 'd1', alt_questions: ['When do you open'], content: 'Question: Your timings?\nAnswer: *9 to 5*\n\nDaily.' }
const logged = () => JSON.stringify([...vi.mocked(console.error).mock.calls, ...vi.mocked(console.info).mock.calls])

beforeEach(() => {
  vi.resetAllMocks()
  h.order.length = 0
  vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', 'true')
  for (const level of ['info', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  h.query.mockResolvedValue([row])
  h.releaseAi.mockImplementation(async () => { h.order.push('release') })
  h.rpc.mockImplementation(async () => { h.order.push('claim'); return { data: true, error: null } })
  h.prepare.mockResolvedValue({ prepared: true })
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('findExactAnswers', () => {
  it.each(['', 'TRUE', '1'])('switch %j: null without a database call', async (value) => {
    vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', value)
    expect(await findExactAnswers('acct', 'when do you open')).toBeNull()
    expect(h.query).not.toHaveBeenCalled()
  })
  it('finds the stored answer by another wording and skips a document that is not a pair', async () => {
    h.query.mockResolvedValue([{ ...row, content: 'plain text' }, row])
    expect((await findExactAnswers('acct', 'When do you open?'))?.match).toEqual({
      score: 1, pair: { sourceId: 's1', documentId: 'd1', question: 'Your timings?', alternates: ['When do you open'], answer: '*9 to 5*\n\nDaily.' },
    })
  })
  it('does not read the pairs for a blank or long message, and finds nothing without pairs', async () => {
    expect(await findExactAnswers('acct', '  ')).toBeNull()
    expect(await findExactAnswers('acct', 'x'.repeat(401))).toBeNull()
    expect(h.query).not.toHaveBeenCalled()
    h.query.mockResolvedValue([])
    expect(await findExactAnswers('acct', 'hi')).toEqual({ match: null, near: [] })
  })
  it('a failed read is null and logs a code only', async () => {
    h.query.mockRejectedValue(new Error('secret row value'))
    expect(await findExactAnswers('acct', 'when do you open')).toBeNull()
    expect(logged()).toContain('exact_answer_lookup_failed')
    expect(logged()).not.toMatch(/secret row value|when do you open/)
  })
})

describe('quotedWithExact', () => {
  const scoredPair = (n: number, answer = `A${n}`): ScoredPair =>
    ({ score: 0.6, pair: { sourceId: `s${n}`, documentId: `d${n}`, question: `Q${n}`, alternates: [], answer } })
  const chunk = (id: string, sourceId: string, content: string, distance: number) => ({ id, content, document_id: `d-${id}`, source_id: sourceId, title: 'T', source_url: null, distance })
  const chunks = [chunk('best', 's1', 'fact '.repeat(80), 0.2), chunk('weak', 's9', 'other '.repeat(80), 0.7)]
  const scored = {
    chunks, retrieval: { semanticDistances: [0.2, 0.7], lexicalRanks: [], agreed: [] }, citations: chunks.map((c) => ({ chunk_id: c.id })),
  } as unknown as ScoredKnowledge

  it('a matched pair first, near pairs last, one already found left out, the match evidence unchanged', () => {
    const out = quotedWithExact(scored, { match: scoredPair(2), near: [scoredPair(1), scoredPair(3)] }, null)
    expect(out.chunks.map((c) => c.id)).toEqual(['exact:s2', 'best', 'weak', 'exact:s3'])
    expect(out.knowledge[0]).toBe('Question: Q2\nAnswer: A2')
    expect(out.citations.map((c) => c.chunk_id)).toEqual(['exact:s2', 'best', 'weak', 'exact:s3'])
    expect(out.citations[0]).toMatchObject({ document_id: 'd2', source_id: 's2', title: 'Q2' })
    expect(out.retrieval).toEqual(scored.retrieval)
  })
  it('without pairs it is what the prompt quoted before', () => {
    expect(quotedWithExact(scored, null, null)).toEqual(quotedKnowledge(scored, null))
    expect(quotedWithExact(scored, { match: null, near: [] }, null)).toEqual(quotedKnowledge(scored, null))
  })
  it('on a tight budget near pairs push no retrieved text out and the confidence stays the same', () => {
    const near = [scoredPair(2, 'x '.repeat(300)), scoredPair(3, 'y '.repeat(300))]
    for (const tokens of [0, 150, 250, 400, 100_000]) {
      const [plain, out] = [quotedKnowledge(scored, { tokens }), quotedWithExact(scored, { match: null, near }, { tokens })]
      expect(out.chunks.filter((c) => !c.id.startsWith('exact:'))).toEqual(plain.chunks)
      expect(assessConfidence({ reply: 'ok', retrieval: out.retrieval })).toEqual(assessConfidence({ reply: 'ok', retrieval: plain.retrieval }))
    }
    expect(quotedWithExact(scored, { match: null, near }, { tokens: 250 }).chunks[0].id).toBe('best')
  })
})

describe('deliverExactAnswer', () => {
  const ANSWER = '**9 to 5**\n\n# Daily  '
  const eligible = vi.fn()
  const onStale = vi.fn()
  const onSent = vi.fn()
  const onSlotClaimed = vi.fn()
  const instagram = {
    prepareInstagramAiReply: h.prepare, sendInstagramAiReply: h.sendInstagram,
    instagramRefusalCode: (e: unknown) => (e as { code?: string }).code ?? null,
  }
  const deliver = (channel: 'whatsapp' | 'instagram' | 'webchat' = 'whatsapp', answer = ANSWER, refuseWhileFlowRuns = false) => deliverExactAnswer({
    accountId: 'acct', userId: 'u', conversationId: 'conv', contactId: 'c', inboundMessageId: 'wamid.1', answer, channel, maxReplies: 5,
    db: { rpc: h.rpc } as never, messengerSend: null, instagramSend: (channel === 'instagram' ? instagram : null) as never, reservation: {} as never, eligible, onStale, onSent, onSlotClaimed, refuseWhileFlowRuns,
  })
  beforeEach(() => { eligible.mockResolvedValue({}) })
  const nothingSent = () => { for (const send of [h.sendWhatsApp, h.sendWebchat, h.sendInstagram]) expect(send).not.toHaveBeenCalled() }

  it('WhatsApp: the hold is given back, one slot claimed and the text sent as written', async () => {
    expect(await deliver()).toEqual({ kind: 'sent', text: ANSWER })
    expect(h.order).toEqual(['release', 'claim'])
    expect(onSlotClaimed).toHaveBeenCalledOnce()
    expect(h.rpc).toHaveBeenCalledWith('claim_ai_reply_slot', { conversation_id: 'conv', max_replies: 5 })
    expect(h.sendWhatsApp).toHaveBeenCalledOnce()
    expect(h.sendWhatsApp.mock.calls[0][0]).toMatchObject({ text: ANSWER, plan: null, inboundMessageId: 'wamid.1', onSent })
  })
  it('website chat and Instagram use their own senders, without buttons', async () => {
    expect(await deliver('webchat')).toMatchObject({ kind: 'sent' })
    expect(h.sendWebchat).toHaveBeenCalledWith(expect.objectContaining({ text: ANSWER, key: 'ai:wamid.1' }))
    expect(onSent).toHaveBeenCalledWith(ANSWER)
    expect(await deliver('instagram')).toMatchObject({ kind: 'sent' })
    expect(h.prepare).toHaveBeenCalledWith('acct', 'conv', ANSWER)
    expect(h.sendInstagram).toHaveBeenCalledWith({ prepared: true }, expect.anything())
    expect(h.sendWhatsApp).not.toHaveBeenCalled()
  })

  it.each([
    ['instagram', ANSWER, () => h.prepare.mockRejectedValue({ code: 'invalid_request' })],
    ['webchat', 'x'.repeat(4001), () => {}],
    ['whatsapp', 'x'.repeat(4097), () => {}],
  ] as const)('%s cannot carry it as written: falls through with nothing released or claimed', async (channel, answer, arrange) => {
    arrange()
    expect(await deliver(channel, answer)).toEqual({ kind: 'fallthrough' })
    expect(h.order).toEqual([])
    nothingSent()
  })
  it.each([['instagram_window_closed', 'stale'], ['not_connected', 'number_disconnected']])('Instagram %s: skipped as %s and the hold is given back', async (code, reason) => {
    h.prepare.mockRejectedValue({ code })
    expect(await deliver('instagram')).toEqual({ kind: 'skipped', reason, unavailable: false, staleCheck: false })
    expect(h.order).toEqual(['release'])
    nothingSent()
  })
  it('an unknown Instagram failure is thrown, with the hold given back', async () => {
    h.prepare.mockRejectedValue(new Error('db'))
    await expect(deliver('instagram')).rejects.toThrow('db')
    expect(h.order).toEqual(['release'])
  })

  it.each([
    ['claim_failed', { data: null, error: { code: '42501' } }],
    ['slot_lost', { data: false, error: null }],
  ])('%s sends nothing', async (reason, result) => {
    h.rpc.mockResolvedValue(result)
    expect(await deliver()).toEqual({ kind: 'skipped', reason, unavailable: true, staleCheck: false })
    expect(onSlotClaimed).not.toHaveBeenCalled()
    nothingSent()
  })
  it('a person took the chat after the claim: stale, nothing sent', async () => {
    eligible.mockResolvedValue(null)
    expect(await deliver()).toEqual({ kind: 'skipped', reason: 'stale', unavailable: false, staleCheck: true })
    nothingSent()
  })
  it("the sender's last check stops it", async () => {
    h.sendWhatsApp.mockImplementation(async (a: { beforeSend: () => Promise<void> }) => { eligible.mockResolvedValue(null); await a.beforeSend() })
    await expect(deliver()).rejects.toThrow('eligibility changed')
    expect(onStale).toHaveBeenCalledOnce()
    expect(onSent).not.toHaveBeenCalled()
  })
  it.each([true, false])('website chat: passes on whether a running flow refuses it (%s)', async (refuseWhileFlowRuns) => {
    await deliver('webchat', ANSWER, refuseWhileFlowRuns)
    expect(h.sendWebchat).toHaveBeenCalledWith(expect.objectContaining({ refuseWhileFlowRuns }))
  })
  it('a website chat refusal is stale; an unclear send is thrown, never retried here', async () => {
    h.sendWebchat.mockRejectedValue(new WebchatAiRefusal('widget_off'))
    expect(await deliver('webchat')).toMatchObject({ kind: 'skipped', reason: 'stale' })
    h.sendWhatsApp.mockRejectedValue(new Error('timeout'))
    await expect(deliver()).rejects.toThrow('timeout')
    expect(h.sendWhatsApp).toHaveBeenCalledOnce()
  })
})
