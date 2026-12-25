import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ requireRole: vi.fn(), validateAiCredentials: vi.fn(), clear: vi.fn(async () => {}) }))
vi.mock('@/lib/auth/account', () => ({ requireRole: h.requireRole, toErrorResponse: () => new Response(null, { status: 403 }) }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: { adminAction: {} } }))
vi.mock('@/lib/ai/workspace-key-alert', () => ({ clearWorkspaceKeyFailures: h.clear }))
vi.mock('@/lib/ai/validate', () => ({ validateAiCredentials: h.validateAiCredentials }))

import { POST } from './route'
import { encrypt } from '@/lib/whatsapp/encryption'

const post = () => POST(new Request('https://crm.test/api/ai/test', { method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', api_key: 'sk-test' }) }))

beforeEach(() => {
  h.requireRole.mockResolvedValue({ db: {}, accountId: 'account-1', userId: 'admin-1' })
  h.validateAiCredentials.mockResolvedValue(undefined)
})
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

it('tests the key with the provider when the kill switch is unset', async () => {
  delete process.env.AI_ENABLED
  expect((await post()).status).toBe(200)
  expect(h.validateAiCredentials).toHaveBeenCalledTimes(1)
})

it('answers 503 ai_disabled without a provider round-trip when AI_ENABLED=false', async () => {
  vi.stubEnv('AI_ENABLED', 'false')
  const response = await post()
  expect(response.status).toBe(503)
  expect((await response.json()).code).toBe('ai_disabled')
  expect(h.validateAiCredentials).not.toHaveBeenCalled()
})

it('clears the own key alert (v1.3-c) only when the saved setup itself passed', async () => {
  const stored = { provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('sk-stored') }
  h.requireRole.mockResolvedValue({
    db: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: stored }) }) }) }) }, accountId: 'account-1', userId: 'admin-1',
  })
  const test = async (body: Record<string, unknown>) =>
    (await POST(new Request('https://crm.test/api/ai/test', { method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', ...body }) }))).json()
  expect(await test({ api_key: 'sk-typed' })).toEqual({ ok: true })
  expect(await test({ model: 'gpt-other' })).toEqual({ ok: true })
  h.validateAiCredentials.mockRejectedValueOnce(new Error('refused'))
  expect(await test({})).not.toHaveProperty('ok')
  expect(h.clear).not.toHaveBeenCalled()
  expect(await test({})).toEqual({ ok: true, key_alert_cleared: true })
  expect(h.clear).toHaveBeenCalledWith('account-1')
})
