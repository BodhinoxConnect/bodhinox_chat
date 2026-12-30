import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ role: 'admin', limited: false, rules: [] as unknown[], save: vi.fn(), available: vi.fn(), can: vi.fn() }))
vi.mock('@/lib/auth/account', async (original) => {
  const { hasMinRole } = await import('@/lib/auth/roles')
  const actual = await original<typeof import('@/lib/auth/account')>()
  return { ...actual, requireRole: async (min: 'admin') => {
    if (!hasMinRole(h.role as 'admin', min)) throw new actual.ForbiddenError('no')
    return { accountId: 'acc', userId: 'user', role: h.role }
  } }
})
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.can }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }))
vi.mock('@/lib/ai/settings', () => ({ isAiFeatureAvailable: h.available }))
vi.mock('@/lib/ai/assess/lead-rules', async (original) => ({ ...(await original<typeof import('@/lib/ai/assess/lead-rules')>()), readLeadRules: async () => h.rules, saveLeadRules: h.save }))
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: !h.limited, limit: 1, remaining: 0, reset: Date.now() }) }))

import { GET, PUT } from './route'

const rule = { text: 'mentions a budget', points: 10, enabled: true }
const put = (body: unknown) => PUT(new Request('https://x.test/api/ai/lead-rules', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }))

beforeEach(() => {
  h.role = 'admin'; h.limited = false; h.rules = [rule]
  h.save.mockReset(); h.can.mockReset(); h.available.mockReset().mockResolvedValue({ ok: true })
  vi.stubEnv('AI_HOT_LEADS_ENABLED', 'true')
})
afterEach(() => vi.unstubAllEnvs())

describe('/api/ai/lead-rules', () => {
  it('says whether the switch and the assessment are on', async () => {
    const response = await GET()
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ available: true, assessment: 'on', hot_from: 70, rules: [rule] })
    h.available.mockResolvedValue({ ok: false, reason: 'feature_off' })
    vi.stubEnv('AI_HOT_LEADS_ENABLED', '1')
    expect(await (await GET()).json()).toMatchObject({ available: false, assessment: 'feature_off' })
  })

  it('saves the whole list as the member', async () => {
    const response = await put({ rules: [{ ...rule, text: ' mentions a budget ' }] })
    expect(response.status).toBe(200)
    expect(h.save).toHaveBeenCalledWith({}, { accountId: 'acc', userId: 'user' }, [rule])
    expect(h.can).toHaveBeenCalledWith(expect.anything(), 'ai.settings')
  })

  it.each([['{', 'broken JSON'], [{ rules: [{ ...rule, points: 0 }] }, '0 points'], [{ rules: Array(6).fill(rule) }, 'six rules'], [{ rules: [rule], account_id: 'other' }, 'another key']])('400 and nothing saved: %j (%s)', async (body) => {
    const response = await put(body)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'invalid' })
    expect(h.save).not.toHaveBeenCalled()
  })

  it('403 for agents and viewers, 429 over the limit, 404 for a save while the switch is off', async () => {
    for (const role of ['agent', 'viewer']) {
      h.role = role
      expect([(await GET()).status, (await put({ rules: [] })).status]).toEqual([403, 403])
    }
    h.role = 'owner'; h.limited = true
    expect((await put({ rules: [] })).status).toBe(429)
    h.limited = false
    vi.stubEnv('AI_HOT_LEADS_ENABLED', '')
    expect((await put({ rules: [] })).status).toBe(404)
    expect(h.save).not.toHaveBeenCalled()
  })
})
