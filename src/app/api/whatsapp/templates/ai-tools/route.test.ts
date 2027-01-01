import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  assertMutation: vi.fn(),
  checkRateLimit: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  requestMeter: vi.fn(),
  beforeAttempt: vi.fn(),
  afterAttempt: vi.fn(),
  finish: vi.fn(),
}))

class FakeAuthError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (error: unknown) =>
    error instanceof FakeAuthError
      ? Response.json({ error: error.message }, { status: error.status })
      : new Response('error', { status: 500 }),
}))
vi.mock('@/lib/auth/session', () => ({ requireSession: mocks.requireSession, assertMutation: mocks.assertMutation }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }))
// The hold and the charge themselves run on a real database in ai-tools.integration.test.ts.
vi.mock('@/lib/ai/budget', () => ({ requestMeter: mocks.requestMeter, chatTokenEstimate: () => 2_000 }))
// rewrite.ts also holds the inbox's Polish; only its pure helpers run here.
vi.mock('@/lib/ai/context-providers/conversation', () => ({ loadTranscript: vi.fn() }))
vi.mock('@/lib/ai/task', () => ({ runAiTask: vi.fn() }))
vi.mock('@/lib/ai/settings', () => ({ isAiFeatureAvailable: vi.fn(), readAiSettings: vi.fn() }))
vi.mock('@/lib/ai/assist/rewrite-prompts', () => ({ listRewritePrompts: vi.fn() }))
vi.mock('@/lib/auth/permissions', () => ({ can: vi.fn() }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn() }))

import { JSON_GENERATION_MAX_OUTPUT_TOKENS } from '@/lib/ai/flow-generator'
import { AiError } from '@/lib/ai/types'
import { GET, POST } from './route'

const usage = { promptTokens: 5, completionTokens: 7, totalTokens: 12 }
const REWRITE = { tool: 'rewrite', action: 'shorter', text: 'Hi {{1}}, your order is ready today', language: 'en_US', kind: 'standard' }
const CATEGORY = { tool: 'category', body_text: 'Hi {{1}}, your order is ready today', locale: 'en' }
const post = (body: unknown) =>
  POST(new Request('https://crm.test/api/whatsapp/templates/ai-tools', { method: 'POST', body: JSON.stringify(body) }))
const answer = (value: unknown) =>
  mocks.generateReply.mockResolvedValue({ text: JSON.stringify(value), handoff: false, usage })

beforeEach(() => {
  vi.stubEnv('TEMPLATE_AI_TOOLS_ENABLED', 'true')
  mocks.requireRole.mockResolvedValue({ db: { tag: 'db' }, accountId: 'account-1', userId: 'admin-1' })
  mocks.requireSession.mockResolvedValue({ sessionId: 's1' })
  mocks.assertMutation.mockResolvedValue(undefined)
  mocks.checkRateLimit.mockReturnValue({ success: true })
  mocks.loadAiConfig.mockResolvedValue({ provider: 'openai', model: 'gpt-test', apiKey: 'secret-key', keySource: 'workspace' })
  mocks.requestMeter.mockReturnValue({
    hooks: { beforeAttempt: mocks.beforeAttempt, afterAttempt: mocks.afterAttempt }, finish: mocks.finish,
  })
  mocks.beforeAttempt.mockResolvedValue(undefined)
  mocks.finish.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

const expectNoProvider = () => {
  expect(mocks.requestMeter).not.toHaveBeenCalled()
  expect(mocks.generateReply).not.toHaveBeenCalled()
}

describe('/api/whatsapp/templates/ai-tools', () => {
  it('GET says whether the tools are on, to admins only', async () => {
    const on = await GET()
    expect(await on.json()).toEqual({ enabled: true })
    expect(on.headers.get('cache-control')).toBe('private, no-store')
    vi.stubEnv('TEMPLATE_AI_TOOLS_ENABLED', '')
    expect(await (await GET()).json()).toEqual({ enabled: false })
    expect(mocks.requireRole).toHaveBeenCalledWith('admin')
    mocks.requireRole.mockRejectedValue(new FakeAuthError('Insufficient workspace role', 403))
    expect((await GET()).status).toBe(403)
  })

  it('POST is 404 with the switch off and touches nothing', async () => {
    vi.stubEnv('TEMPLATE_AI_TOOLS_ENABLED', '')
    expect((await post(REWRITE)).status).toBe(404)
    expect(mocks.loadAiConfig).not.toHaveBeenCalled()
    expectNoProvider()
  })

  it('requires the admin role and the Origin/CSRF proof', async () => {
    mocks.requireRole.mockRejectedValueOnce(new FakeAuthError('Insufficient workspace role', 403))
    expect((await post(REWRITE)).status).toBe(403)
    expect(mocks.requireRole).toHaveBeenCalledWith('admin')
    mocks.assertMutation.mockRejectedValueOnce(new FakeAuthError('Unauthorized', 401))
    expect((await post(REWRITE)).status).toBe(401)
    expect(mocks.loadAiConfig).not.toHaveBeenCalled()
    expectNoProvider()
  })

  it('limits per user and per workspace before the provider', async () => {
    mocks.checkRateLimit.mockReturnValueOnce({ success: false })
    expect((await post(REWRITE)).status).toBe(429)
    mocks.checkRateLimit.mockReturnValueOnce({ success: true }).mockReturnValueOnce({ success: false })
    expect((await post(REWRITE)).status).toBe(429)
    expect(mocks.checkRateLimit.mock.calls.map((c) => c[0])).toEqual([
      'ai-template-tools:admin-1', 'ai-template-tools:admin-1', 'ai-template-tools-acct:account-1',
    ])
    expectNoProvider()
  })

  it('refuses an oversized body, an unknown tool and bad input', async () => {
    const code = async (body: unknown) => {
      const res = await post(body)
      expect(res.status).toBe(400)
      return (await res.json()).code
    }
    expect(await code({ ...REWRITE, pad: 'x'.repeat(16 * 1024) })).toBe('toolInvalid')
    expect(await code({ ...REWRITE, tool: 'send' })).toBe('toolInvalid')
    expect(await code({ ...REWRITE, action: 'translate' })).toBe('actionInvalid')
    expect(await code({ ...CATEGORY, body_text: '' })).toBe('textRequired')
    expect(await code({ ...REWRITE, text: 'Hi {{name}}, welcome' })).toBe('invalid_text')
    expectNoProvider()
  })

  it('returns 409 when AI is not configured', async () => {
    mocks.loadAiConfig.mockResolvedValue(null)
    const res = await post(REWRITE)
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('ai_not_configured')
    expectNoProvider()
  })

  it('refuses with the plan error before the provider when the credits are used up', async () => {
    mocks.beforeAttempt.mockRejectedValueOnce(new FakeAuthError('Upgrade for more.', 402))
    expect((await post(REWRITE)).status).toBe(402)
    expect(mocks.generateReply).not.toHaveBeenCalled()
  })

  it('rewrites with one metered call and logs no template text', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level))
    answer({ text: 'Hi {{1}}, it is ready today' })
    const res = await post(REWRITE)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'Hi {{1}}, it is ready today' })
    expect(mocks.requestMeter).toHaveBeenCalledTimes(1)
    expect(mocks.requestMeter).toHaveBeenCalledWith('account-1', 2_000, {
      memberId: 'admin-1', conversationId: null, mode: 'draft', provider: 'openai', model: 'gpt-test', keySource: 'workspace',
    })
    expect(mocks.beforeAttempt).toHaveBeenCalledTimes(1)
    expect(mocks.afterAttempt).toHaveBeenCalledTimes(1)
    expect(mocks.afterAttempt).toHaveBeenCalledWith(usage, { promptChars: expect.any(Number), outputChars: expect.any(Number) })
    expect(mocks.finish).toHaveBeenCalledTimes(1)
    expect(mocks.finish).toHaveBeenCalledWith(undefined)
    expect(mocks.generateReply).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: JSON_GENERATION_MAX_OUTPUT_TOKENS }))
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('suggests a category', async () => {
    answer({ category: 'Utility', reason: 'It is about an order.' })
    const res = await post(CATEGORY)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ category: 'Utility', reason: 'It is about an order.' })
    expect(mocks.finish).toHaveBeenCalledTimes(1)
  })

  it('answers 422 for a refused rewrite, still charged once', async () => {
    answer({ text: 'It is ready today' })
    const res = await post(REWRITE)
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('variables_changed')
    expect(mocks.afterAttempt).toHaveBeenCalledTimes(1)
    expect(mocks.finish).toHaveBeenCalledTimes(1)
  })

  it('hands a provider error to the meter once and maps it', async () => {
    const error = new AiError('Provider is busy', { code: 'provider_error', status: 502 })
    mocks.generateReply.mockRejectedValueOnce(error)
    const res = await post(REWRITE)
    expect(res.status).toBe(502)
    expect(mocks.afterAttempt).not.toHaveBeenCalled()
    expect(mocks.finish).toHaveBeenCalledTimes(1)
    expect(mocks.finish).toHaveBeenCalledWith(error)
  })
})
