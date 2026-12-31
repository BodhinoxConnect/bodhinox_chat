import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requirePermission: vi.fn(),
  checkRateLimit: vi.fn(),
  readAiSettings: vi.fn(),
  writeAiSettings: vi.fn(),
  aiConfigured: vi.fn(),
  holdingMessageDefaultFor: vi.fn(),
  autoTranslateOverview: vi.fn(),
}))
vi.mock('@/lib/ai/auto-translate', () => ({ autoTranslateOverview: h.autoTranslateOverview }))
vi.mock('@/lib/ai/holding-message', () => ({ holdingMessageDefaultFor: h.holdingMessageDefaultFor }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: Error & { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.requirePermission }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit, rateLimitResponse: () => new Response(null, { status: 429 }), RATE_LIMITS: { adminAction: {} },
}))
vi.mock('@/lib/ai/settings', async (original) => ({
  ...(await original<typeof import('@/lib/ai/settings')>()),
  readAiSettings: h.readAiSettings, writeAiSettings: h.writeAiSettings, aiConfigured: h.aiConfigured,
}))

import { GET, PUT } from './route'
import { DEFAULT_AI_SETTINGS, parseSettingsPatch } from '@/lib/ai/settings'

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' }
const put = (body: unknown) => PUT(new Request('https://crm.test/api/ai/settings', { method: 'PUT', body: JSON.stringify(body) }))

beforeEach(() => {
  delete process.env.AI_ENABLED
  h.requireRole.mockResolvedValue(ctx)
  h.requirePermission.mockResolvedValue(undefined)
  h.checkRateLimit.mockReturnValue({ success: true })
  h.readAiSettings.mockResolvedValue({ ...DEFAULT_AI_SETTINGS })
  h.writeAiSettings.mockImplementation(async (_tx: unknown, _c: unknown, patch: object) => ({ ...DEFAULT_AI_SETTINGS, ...patch }))
  h.aiConfigured.mockResolvedValue(false)
  h.holdingMessageDefaultFor.mockResolvedValue('Standard holding text')
})
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs() })

describe('GET /api/ai/settings', () => {
  it('needs an admin with ai.settings and shows every feature off by default', async () => {
    const response = await GET()
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.requirePermission).toHaveBeenCalledWith({ accountId: ctx.accountId, userId: ctx.userId, role: 'admin' }, 'ai.settings')
    const settings: Partial<typeof DEFAULT_AI_SETTINGS> = { ...DEFAULT_AI_SETTINGS }
    delete settings.transcripts_enabled
    delete settings.goods_orders_enabled
    delete settings.call_details_enabled
    delete settings.call_detail_fields
    delete settings.auto_translate_enabled
    delete settings.auto_translate_daily_limit
    expect(await response.json()).toEqual({ settings, deployment_enabled: true, configured: false,
      holding_message_default: 'Standard holding text', rewrite_available: false, goods_orders_available: false, call_details_available: false })
    expect(h.holdingMessageDefaultFor).toHaveBeenCalledWith({}, ctx.accountId)
  })

  it('offers Polish only while AI_REWRITE_ENABLED is exactly true', async () => {
    vi.stubEnv('AI_REWRITE_ENABLED', 'true')
    expect((await (await GET()).json()).rewrite_available).toBe(true)
    expect(await (await put({ rewrite_enabled: true, rewrite_brand_tone: ' Warm ' })).json()).toMatchObject({
      rewrite_available: true, settings: { rewrite_enabled: true, rewrite_brand_tone: 'Warm' } })
  })

  it('offers voice note transcripts only with the switch on and a provider set up', async () => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'openai')
    vi.stubEnv('AI_TRANSCRIBE_API_KEY', 'test-only-key')
    for (const off of [await (await GET()).json(), await (await put({ summaries_enabled: true })).json()]) {
      expect(off).not.toHaveProperty('transcripts_available')
      expect(off.settings).toHaveProperty('summaries_enabled')
      expect(off.settings).not.toHaveProperty('transcripts_enabled')
    }
    expect(parseSettingsPatch({ transcripts_enabled: true })).toBeNull()
    expect(parseSettingsPatch({ summaries_enabled: true, transcripts_enabled: 'x' })).toEqual({ summaries_enabled: true })
    vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', 'true')
    expect(await (await put({ transcripts_enabled: true })).json()).toMatchObject({ transcripts_available: true, settings: { transcripts_enabled: true } })
    vi.stubEnv('AI_TRANSCRIBE_API_KEY', '')
    expect((await (await GET()).json()).transcripts_available).toBe(false)
  })

  it('offers AI orders for goods that ship only while AI_ORDER_TAKING_ENABLED is on (left-d)', async () => {
    for (const off of [await (await GET()).json(), await (await put({ summaries_enabled: true, goods_orders_enabled: true })).json()]) {
      expect(off.goods_orders_available).toBe(false)
      expect(off.settings).not.toHaveProperty('goods_orders_enabled')
    }
    expect(h.writeAiSettings.mock.calls.at(-1)?.[2]).toEqual({ summaries_enabled: true })
    expect(parseSettingsPatch({ goods_orders_enabled: true })).toBeNull()
    for (const name of ['AI_RICH_REPLIES_ENABLED', 'AI_SELLING_ENABLED', 'AI_ORDER_TAKING_ENABLED']) vi.stubEnv(name, 'true')
    expect(await (await put({ goods_orders_enabled: true })).json()).toMatchObject({ goods_orders_available: true, settings: { goods_orders_enabled: true } })
    expect((await (await GET()).json()).settings.goods_orders_enabled).toBe(false)
    expect((await put({ goods_orders_enabled: 'yes' })).status).toBe(400)
  })

  it('offers contact details from calls only while AI_CONTACT_DETAILS_V2_ENABLED is exactly true (v3.4-b)', async () => {
    const custom = 'custom:77777777-7777-4777-8777-777777777777'
    for (const off of [await (await GET()).json(), await (await put({ summaries_enabled: true, call_details_enabled: true, call_detail_fields: ['name'] })).json()]) {
      expect(off.call_details_available).toBe(false)
      expect(off.settings).not.toHaveProperty('call_details_enabled')
      expect(off.settings).not.toHaveProperty('call_detail_fields')
    }
    expect(h.writeAiSettings.mock.calls.at(-1)?.[2]).toEqual({ summaries_enabled: true })
    expect(parseSettingsPatch({ call_details_enabled: true, call_detail_fields: ['name'] })).toBeNull()
    vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true')
    expect((await (await GET()).json())).toMatchObject({ call_details_available: true,
      settings: { call_details_enabled: false, call_detail_fields: ['name', 'email', 'company'] } })
    expect(await (await put({ call_details_enabled: true, call_detail_fields: ['email', custom] })).json())
      .toMatchObject({ settings: { call_details_enabled: true, call_detail_fields: ['email', custom] } })
    expect(parseSettingsPatch({ call_detail_fields: [] })).toEqual({ call_detail_fields: [] })
    for (const call_detail_fields of [['phone'], ['opted_in_at'], ['name', 'name'], ['custom:x'], 'name', [1],
      Array.from({ length: 11 }, (_, i) => `custom:77777777-7777-4777-8777-7777777777${10 + i}`)])
      expect((await put({ call_detail_fields })).status, JSON.stringify(call_detail_fields)).toBe(400)
  })

  it('offers automatic translation only while AI_AUTO_TRANSLATE_ENABLED is exactly true (v3.4-c)', async () => {
    const keys = { auto_translate_enabled: true, auto_translate_daily_limit: 20 }
    for (const off of [await (await GET()).json(), await (await put({ summaries_enabled: true, ...keys })).json()]) {
      expect(off).not.toHaveProperty('auto_translate')
      expect(off.settings).not.toHaveProperty('auto_translate_enabled')
      expect(off.settings).not.toHaveProperty('auto_translate_daily_limit')
    }
    expect(h.writeAiSettings.mock.calls.at(-1)?.[2]).toEqual({ summaries_enabled: true })
    expect(h.autoTranslateOverview).not.toHaveBeenCalled()
    vi.stubEnv('AI_AUTO_TRANSLATE_ENABLED', 'true')
    const overview = { estimate: { messages: 400, credits: 100 }, used_today: 3, paused: null }
    h.autoTranslateOverview.mockResolvedValue(overview)
    expect(await (await GET()).json()).toMatchObject({ auto_translate: overview, settings: { auto_translate_enabled: false, auto_translate_daily_limit: 500 } })
    expect(await (await put(keys)).json()).toMatchObject({ auto_translate: overview, settings: keys })
    expect(h.autoTranslateOverview).toHaveBeenLastCalledWith({}, ctx.accountId, 20)
    for (const auto_translate_daily_limit of [0, 10_001, 1.5, '5', null]) expect((await put({ auto_translate_daily_limit })).status).toBe(400)
    expect((await put({ auto_translate_enabled: 'yes' })).status).toBe(400)
  })

  it('refuses a member below admin and a restricted admin', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }))
    expect((await GET()).status).toBe(403)
    h.requirePermission.mockRejectedValueOnce(Object.assign(new Error('restricted'), { status: 403 }))
    expect((await GET()).status).toBe(403)
    expect(h.readAiSettings).not.toHaveBeenCalled()
  })

  it('reports the deployment switch', async () => {
    vi.stubEnv('AI_ENABLED', 'false')
    expect((await (await GET()).json()).deployment_enabled).toBe(false)
  })
})

describe('PUT /api/ai/settings', () => {
  it('saves valid switches as the caller', async () => {
    const response = await put({ summaries_enabled: true, monthly_token_cap: 50000 })
    expect(response.status).toBe(200)
    expect(h.writeAiSettings).toHaveBeenCalledWith({}, { accountId: ctx.accountId, userId: ctx.userId }, { summaries_enabled: true, monthly_token_cap: 50000 })
    expect((await response.json()).settings).toMatchObject({ summaries_enabled: true, monthly_token_cap: 50000 })
  })

  it('saves a holding message as the caller and returns the standard text too', async () => {
    const response = await put({ holding_message: '  We will be right with you.  ' })
    expect(response.status).toBe(200)
    expect(h.writeAiSettings).toHaveBeenCalledWith({}, { accountId: ctx.accountId, userId: ctx.userId }, { holding_message: 'We will be right with you.' })
    const body = await response.json()
    expect(body.settings.holding_message).toBe('We will be right with you.')
    expect(body.holding_message_default).toBe('Standard holding text')
  })

  it('clears the holding message with null or blank text', async () => {
    await put({ holding_message: null })
    await put({ holding_message: '   ' })
    expect(h.writeAiSettings.mock.calls.map((c) => c[2])).toEqual([{ holding_message: null }, { holding_message: null }])
  })

  it('refuses a holding message change from a non-admin or a restricted admin', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('role'), { status: 403 }))
    expect((await put({ holding_message: 'Hi' })).status).toBe(403)
    h.requirePermission.mockRejectedValueOnce(Object.assign(new Error('restricted'), { status: 403 }))
    expect((await put({ holding_message: 'Hi' })).status).toBe(403)
    expect(h.writeAiSettings).not.toHaveBeenCalled()
  })

  it.each([{}, { summaries_enabled: 'yes' }, { monthly_token_cap: 0 }, { monthly_token_cap: 1.5 }, { monthly_token_cap: -3 }, null, [],
    { holding_message: 'x'.repeat(301) }, { holding_message: 'Hi {{contact.name}}' }, { holding_message: 42 }, { holding_message: 'a\u0007b' }])('rejects %j', async (body) => {
    expect((await put(body)).status).toBe(400)
    expect(h.writeAiSettings).not.toHaveBeenCalled()
  })

  it('ignores the Polish keys while AI_REWRITE_ENABLED is off', async () => {
    vi.stubEnv('AI_REWRITE_ENABLED', '')
    expect((await put({ rewrite_enabled: true, rewrite_brand_tone: 'Warm' })).status).toBe(400)
    expect(h.writeAiSettings).not.toHaveBeenCalled()
    await put({ insights_enabled: true, rewrite_enabled: true })
    expect(h.writeAiSettings.mock.calls[0][2]).toEqual({ insights_enabled: true })
  })

  it('needs ai.settings and respects the rate limit', async () => {
    h.requirePermission.mockRejectedValueOnce(Object.assign(new Error('restricted'), { status: 403 }))
    expect((await put({ insights_enabled: true })).status).toBe(403)
    h.checkRateLimit.mockReturnValueOnce({ success: false })
    expect((await put({ insights_enabled: true })).status).toBe(429)
    expect(h.writeAiSettings).not.toHaveBeenCalled()
  })
})

describe('parseSettingsPatch', () => {
  it('accepts toggles and a nullable cap, ignores unknown keys', () => {
    expect(parseSettingsPatch({ assessment_enabled: false, monthly_token_cap: null, other: 1 })).toEqual({ assessment_enabled: false, monthly_token_cap: null })
  })
})
