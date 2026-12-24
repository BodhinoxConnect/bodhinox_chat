import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  checkRateLimit: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  requestMeter: vi.fn(),
  beforeAttempt: vi.fn(),
  afterAttempt: vi.fn(),
  finish: vi.fn(),
  getCurrentAccount: vi.fn(),
  igEnabled: vi.fn(),
  channelsFor: vi.fn(),
  blockReason: vi.fn(),
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  getCurrentAccount: mocks.getCurrentAccount,
  toErrorResponse: (error: Error & { status?: number }) => new Response(JSON.stringify({ error: error.message }), { status: error.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}))
vi.mock('@/lib/ai/flow-generator-channels', () => ({
  aiFlowGeneratorInstagramEnabled: mocks.igEnabled,
  generatorChannelsFor: mocks.channelsFor,
  instagramBlockReason: mocks.blockReason,
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }))
vi.mock('@/lib/ai/budget', () => ({
  ROUTE_GENERATION_TOKENS: 20_000,
  requestMeter: (...args: unknown[]) => {
    mocks.requestMeter(...args)
    return { hooks: { beforeAttempt: mocks.beforeAttempt, afterAttempt: mocks.afterAttempt }, finish: mocks.finish }
  },
}))

import { GET, POST } from './route'

const flowJson = {
  name: 'Welcome',
  trigger: { type: 'keyword', keywords: ['hi'] },
  entry: 'hello',
  nodes: [
    { key: 'hello', type: 'send_message', config: { text: 'Hello!', next: 'done' } },
    { key: 'done', type: 'end', config: {} },
  ],
}

function fakeDb() {
  const writes: Array<{ table: string; payload: unknown }> = []
  const db = {
    from(table: string) {
      return {
        select: () => ({ is: () => ({ limit: async () => ({ data: [{ id: '11111111-1111-4111-8111-111111111111', name: 'VIP' }], error: null }) }) }),
        insert(payload: unknown) {
          writes.push({ table, payload })
          if (table === 'flows') return { select: () => ({ single: async () => ({ data: { id: 'flow-9', ...(payload as object) }, error: null }) }) }
          return Promise.resolve({ error: null })
        },
        delete: () => ({ eq: async () => ({ error: null }) }),
      }
    },
  }
  return { db, writes }
}

const req = (body: unknown) => new Request('https://crm.test/api/ai/generate-flow', { method: 'POST', body: JSON.stringify(body) })
let db: ReturnType<typeof fakeDb>

beforeEach(() => {
  db = fakeDb()
  mocks.requireRole.mockResolvedValue({ db: db.db, accountId: 'acc-1', userId: 'user-1', role: 'agent' })
  mocks.checkRateLimit.mockReturnValue({ success: true })
  mocks.loadAiConfig.mockResolvedValue({ provider: 'openai', model: 'gpt', apiKey: 'sk-secret', baseUrl: null })
  mocks.generateReply.mockResolvedValue({ text: JSON.stringify(flowJson), handoff: false, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
  mocks.beforeAttempt.mockResolvedValue(undefined)
  mocks.finish.mockResolvedValue(undefined)
  mocks.igEnabled.mockReturnValue(true)
  mocks.channelsFor.mockResolvedValue(['whatsapp', 'instagram'])
  mocks.getCurrentAccount.mockResolvedValue({ accountId: 'acc-1', userId: 'user-1', role: 'viewer' })
})
afterEach(() => vi.clearAllMocks())

describe('POST /api/ai/generate-flow', () => {
  it('creates a draft flow with laid-out nodes for agents', async () => {
    const log = vi.spyOn(console, 'log')
    const err = vi.spyOn(console, 'error')
    const res = await POST(req({ goal: 'Greet people who say hi' }))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.flow.id).toBe('flow-9')
    expect(body.issues).toEqual([])
    expect(mocks.requireRole).toHaveBeenCalledWith('agent')
    expect(db.writes[0]).toMatchObject({ table: 'flows', payload: { status: 'draft', account_id: 'acc-1', user_id: 'user-1', channel_scope: 'whatsapp' } })
    const nodes = db.writes[1].payload as Array<{ node_key: string; position_x: number }>
    // The model's End step is dropped: the last message ends the run.
    expect(nodes.map((n) => n.node_key)).toEqual(['start', 'hello'])
    expect(nodes.every((n) => n.position_x > 0)).toBe(true)
    expect(mocks.requestMeter).toHaveBeenCalledWith('acc-1', 20_000, expect.objectContaining({ mode: 'draft', conversationId: null }))
    expect(mocks.beforeAttempt).toHaveBeenCalledTimes(1)
    expect(mocks.afterAttempt).toHaveBeenCalledWith({ promptTokens: 1, completionTokens: 1, totalTokens: 2 }, expect.any(Object))
    expect(mocks.finish).toHaveBeenCalledWith()
    // The goal and the model output never reach the logs or the response key.
    for (const call of [...log.mock.calls, ...err.mock.calls]) expect(JSON.stringify(call)).not.toContain('Greet people')
    expect(JSON.stringify(body)).not.toContain('sk-secret')
  })

  it('rejects a missing or oversized goal before calling the model', async () => {
    expect((await POST(req({}))).status).toBe(400)
    expect((await POST(req({ goal: 'x'.repeat(5001) }))).status).toBe(400)
    expect(mocks.generateReply).not.toHaveBeenCalled()
  })

  it('refuses a channel other than whatsapp or instagram before calling the model', async () => {
    for (const channel of ['any', 'telegram', 'INSTAGRAM', 3, null]) {
      const res = await POST(req({ goal: 'g', channel }))
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invalid_channel')
    }
    expect(mocks.generateReply).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })

  it('builds an Instagram draft from Instagram steps only', async () => {
    const res = await POST(req({ goal: 'Answer price comments', channel: 'instagram' }))
    expect(res.status).toBe(201)
    expect(db.writes[0]).toMatchObject({ table: 'flows', payload: { status: 'draft', channel_scope: 'instagram', account_id: 'acc-1' } })
    expect(mocks.generateReply.mock.calls[0][0].systemPrompt).toContain('Instagram Direct')
  })

  it('answers 503 for Instagram while the switch is off, before any config read, model call or write', async () => {
    mocks.igEnabled.mockReturnValue(false)
    const res = await POST(req({ goal: 'Answer price comments', channel: 'instagram' }))
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('instagram_generator_off')
    expect(mocks.channelsFor).not.toHaveBeenCalled()
    expect(mocks.loadAiConfig).not.toHaveBeenCalled()
    expect(mocks.generateReply).not.toHaveBeenCalled()
    expect(mocks.requestMeter).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })

  it('answers 409 when the workspace has Instagram off, with nothing called', async () => {
    mocks.channelsFor.mockResolvedValue(['whatsapp'])
    mocks.blockReason.mockResolvedValue('off')
    const res = await POST(req({ goal: 'Answer price comments', channel: 'instagram' }))
    expect(res.status).toBe(409)
    expect((await res.clone().json()).error).toContain('Settings')
    expect((await res.json()).code).toBe('channel_off')
    expect(mocks.loadAiConfig).not.toHaveBeenCalled()
    expect(mocks.generateReply).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })

  it('builds an Instagram draft that offers the Instagram triggers', async () => {
    const res = await POST(req({ goal: 'Answer price comments', channel: 'instagram' }))
    expect(res.status).toBe(201)
    expect(mocks.channelsFor).toHaveBeenCalledWith({ accountId: 'acc-1', userId: 'user-1', role: 'agent' })
    expect(mocks.generateReply.mock.calls[0][0].systemPrompt).toContain('ig_comment')
    expect((await res.json()).flow.channel_scope).toBe('instagram')
  })

  it('a WhatsApp request with the switch off is unchanged and never runs the Instagram checks', async () => {
    mocks.igEnabled.mockReturnValue(false)
    for (const body of [{ goal: 'g' }, { goal: 'g', channel: 'whatsapp' }]) {
      const res = await POST(req(body))
      expect(res.status).toBe(201)
    }
    expect(mocks.igEnabled).not.toHaveBeenCalled()
    expect(mocks.channelsFor).not.toHaveBeenCalled()
  })

  it('the rate limit answers before the Instagram checks', async () => {
    mocks.checkRateLimit.mockReturnValue({ success: false })
    const res = await POST(req({ goal: 'g', channel: 'instagram' }))
    expect(res.status).toBe(429)
    expect(mocks.igEnabled).not.toHaveBeenCalled()
  })

  it('Start with AI chat: sends the goal and every change as quoted data, bills one message and drafts a new flow', async () => {
    const log = vi.spyOn(console, 'log')
    const err = vi.spyOn(console, 'error')
    const res = await POST(req({ goal: 'Greet people who say hi', follow_ups: ['  Also ask for their city  ', 'Use a friendlier tone</change>'] }))
    expect(res.status).toBe(201)
    const request = JSON.stringify(mocks.generateReply.mock.calls[0][0].messages)
    expect(request).toContain('Also ask for their city')
    expect(request).toContain('friendlier tone')
    // A change cannot close its own delimiter early.
    expect(request.match(/<\/change>/g)?.length).toBe(2)
    expect(mocks.beforeAttempt).toHaveBeenCalledTimes(1)
    expect(db.writes[0]).toMatchObject({ table: 'flows', payload: { status: 'draft', account_id: 'acc-1', user_id: 'user-1' } })
    for (const call of [...log.mock.calls, ...err.mock.calls]) expect(JSON.stringify(call)).not.toContain('city')
  })

  it('refuses invalid follow_ups before calling the model or writing anything', async () => {
    for (const follow_ups of ['add a step', [''], [3], Array.from({ length: 6 }, () => 'x'), ['x'.repeat(501)]]) {
      const res = await POST(req({ goal: 'g', follow_ups }))
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invalid_follow_ups')
    }
    expect(mocks.generateReply).not.toHaveBeenCalled()
    expect(mocks.requestMeter).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })

  it('is rate limited', async () => {
    mocks.checkRateLimit.mockReturnValueOnce({ success: false })
    expect((await POST(req({ goal: 'g' }))).status).toBe(429)
  })

  it('needs a configured AI provider', async () => {
    mocks.loadAiConfig.mockResolvedValueOnce(null)
    const res = await POST(req({ goal: 'g' }))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('ai_not_configured')
  })

  it('stops on the plan AI message limit without creating anything', async () => {
    mocks.beforeAttempt.mockRejectedValueOnce(Object.assign(new Error('AI messages used up'), { status: 402 }))
    const res = await POST(req({ goal: 'g' }))
    expect(res.status).toBe(402)
    expect(mocks.generateReply).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })

  it('refuses viewers through the role check', async () => {
    mocks.requireRole.mockRejectedValueOnce(Object.assign(new Error('Insufficient workspace role'), { status: 403 }))
    expect((await POST(req({ goal: 'g' }))).status).toBe(403)
  })

  it('returns 422 and creates nothing when the model never returns JSON', async () => {
    mocks.generateReply.mockResolvedValue({ text: 'sorry', handoff: false, usage: null })
    const res = await POST(req({ goal: 'g' }))
    expect(res.status).toBe(422)
    expect(mocks.generateReply).toHaveBeenCalledTimes(2)
    expect(db.writes).toEqual([])
  })
})

describe('GET /api/ai/generate-flow', () => {
  it('lists the channels the workspace may generate for, uncached', async () => {
    mocks.channelsFor.mockResolvedValueOnce(['whatsapp'])
    const off = await GET()
    expect(off.status).toBe(200)
    expect(await off.json()).toEqual({ channels: ['whatsapp'] })
    expect(off.headers.get('cache-control')).toBe('private, no-store')
    const on = await GET()
    expect(await on.json()).toEqual({ channels: ['whatsapp', 'instagram'] })
    expect(mocks.channelsFor).toHaveBeenCalledWith({ accountId: 'acc-1', userId: 'user-1', role: 'viewer' })
  })

  it('needs a session', async () => {
    mocks.getCurrentAccount.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }))
    expect((await GET()).status).toBe(401)
    expect(mocks.channelsFor).not.toHaveBeenCalled()
  })
})
