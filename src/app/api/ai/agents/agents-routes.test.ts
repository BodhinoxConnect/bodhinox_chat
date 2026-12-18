import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rate: vi.fn(),
  listAgents: vi.fn(),
  createAgent: vi.fn(),
  getAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  duplicateAgent: vi.fn(),
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: Error & { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.rate,
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}))
const voice = vi.hoisted(() => ({ available: vi.fn(async () => true) }))
vi.mock('@/lib/db/tenant', async (orig) => ({ ...(await orig<typeof import('@/lib/db/tenant')>()), withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [{ currency: 'INR' }] }) }))
vi.mock('@/lib/ai/transcribe/repo', () => ({ transcriptsAvailable: voice.available }))
vi.mock('@/lib/ai/agents', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/agents')>()),
  listAgents: h.listAgents, createAgent: h.createAgent, getAgent: h.getAgent,
  updateAgent: h.updateAgent, deleteAgent: h.deleteAgent, duplicateAgent: h.duplicateAgent,
}))

const assets = vi.hoisted(() => ({ list: vi.fn(), replace: vi.fn() }))
vi.mock('@/lib/ai/agent-assets', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/agent-assets')>()), listAgentAssets: assets.list, replaceAgentAssets: assets.replace,
}))

import { GET as list, POST as create } from './route'
import { GET as getAssets, PUT as putAssets } from './[id]/assets/route'
import { DELETE as remove, GET as getOne, PATCH as patch } from './[id]/route'
import { POST as duplicate } from './[id]/duplicate/route'
import { AgentError } from '@/lib/ai/agents'

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' }
const tenant = { accountId: ctx.accountId, userId: ctx.userId, role: 'admin' }
const id = '33333333-3333-4333-8333-333333333333'
const params = { params: Promise.resolve({ id }) }
const json = (body: unknown, method = 'POST') => new Request('http://local/api/ai/agents', { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const refuse = (status: number) => h.requireRole.mockRejectedValueOnce(Object.assign(new Error('no'), { status }))

beforeEach(() => {
  h.requireRole.mockResolvedValue(ctx)
  h.rate.mockReturnValue({ success: true })
})
afterEach(() => vi.clearAllMocks())

describe('/api/ai/agents', () => {
  it('lists for any member inside the caller tenant, never cached', async () => {
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    const res = await list()
    expect(res.status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('viewer')
    expect(h.listAgents).toHaveBeenCalledWith(tenant)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('creates only as an admin, after validating the body', async () => {
    h.createAgent.mockResolvedValue({ id })
    const res = await create(json({ name: 'Bookings', instructions: 'Book tables', channels: ['whatsapp'] }))
    expect(res.status).toBe(201)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.createAgent).toHaveBeenCalledWith(tenant, expect.objectContaining({ name: 'Bookings' }))

    refuse(403)
    expect((await create(json({ name: 'X', instructions: 'Y' }))).status).toBe(403)
    const bad = await create(json({ name: 'X', instructions: 'Y', account_id: ctx.accountId }))
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('invalid_input')
    expect(h.createAgent).toHaveBeenCalledTimes(1)
  })

  it('is rate limited before any write', async () => {
    h.rate.mockReturnValueOnce({ success: false })
    expect((await create(json({ name: 'X', instructions: 'Y' }))).status).toBe(429)
    expect(h.createAgent).not.toHaveBeenCalled()
  })

  it('maps agent refusals to stable codes', async () => {
    h.createAgent.mockRejectedValueOnce(new AgentError('limit_reached'))
    const res = await create(json({ name: 'X', instructions: 'Y' }))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('limit_reached')
  })
})

describe('/api/ai/agents/:id', () => {
  it('answers 404 for an agent the caller cannot see', async () => {
    h.getAgent.mockResolvedValue(null)
    const res = await getOne(new Request('http://local'), params)
    expect(res.status).toBe(404)
    expect(h.getAgent).toHaveBeenCalledWith(tenant, id)
  })

  it('edits and moves as an admin only', async () => {
    h.updateAgent.mockResolvedValue({ id })
    expect((await patch(json({ enabled: true }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent).toHaveBeenCalledWith(tenant, id, { enabled: true })
    expect((await patch(json({ move: 'up' }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent).toHaveBeenLastCalledWith(tenant, id, { move: 'up' })
    expect((await patch(json({ move: 'sideways' }, 'PATCH'), params)).status).toBe(400)
    expect((await patch(json({ is_default: true }, 'PATCH'), params)).status).toBe(400)
    refuse(403)
    expect((await patch(json({ enabled: false }, 'PATCH'), params)).status).toBe(403)
    expect(h.updateAgent).toHaveBeenCalledTimes(2)
  })

  it('refuses to delete the default agent', async () => {
    h.deleteAgent.mockRejectedValueOnce(new AgentError('default_agent'))
    const res = await remove(new Request('http://local', { method: 'DELETE' }), params)
    expect(res.status).toBe(409)
    refuse(403)
    expect((await remove(new Request('http://local', { method: 'DELETE' }), params)).status).toBe(403)
    expect(h.deleteAgent).toHaveBeenCalledTimes(1)
  })

  it('duplicates as an admin only', async () => {
    h.duplicateAgent.mockResolvedValue({ id: 'copy' })
    expect((await duplicate(new Request('http://local', { method: 'POST' }), params)).status).toBe(201)
    expect(h.duplicateAgent).toHaveBeenCalledWith(tenant, id)
    refuse(403)
    expect((await duplicate(new Request('http://local', { method: 'POST' }), params)).status).toBe(403)
  })
})

describe('answer voice notes (v1.5-b)', () => {
  afterEach(() => vi.unstubAllEnvs())
  it('says whether voice notes are written out, and nothing while the switch is off', async () => {
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    expect(await (await list()).json()).not.toHaveProperty('voice_notes')
    expect(voice.available).not.toHaveBeenCalled()
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true')
    expect((await (await list()).json()).voice_notes).toBe('ready')
    voice.available.mockResolvedValueOnce(false)
    expect((await (await list()).json()).voice_notes).toBe('transcripts_off')
  })
  it('saves the choice only while the switch is on; a lone key is never a 400', async () => {
    h.updateAgent.mockResolvedValue({ id })
    expect((await patch(json({ answer_voice_notes: true }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent.mock.calls.every((c) => !('answer_voice_notes' in c[2]))).toBe(true)
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true')
    expect((await patch(json({ answer_voice_notes: true }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent).toHaveBeenLastCalledWith(tenant, id, { answer_voice_notes: true })
  })
})

describe('hand-over choices (v1.5-c)', () => {
  const rules = { keywords: ['refund'], handoff_message_mode: 'workspace', handoff_to: 'queue' }
  afterEach(() => vi.unstubAllEnvs())
  it.each([['', false], ['true', true]])('with the switch %j', async (value, on) => {
    vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', value)
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    expect(await (await list()).json()).toEqual({ agents: [], profile_saved: false, fallback_available: on })
    const saved = on ? rules : { keywords: ['refund'] }
    h.createAgent.mockResolvedValue({ id })
    await create(json({ name: 'A', instructions: 'B', handoff_rules: rules }))
    expect(h.createAgent.mock.calls[0][1].handoff_rules).toEqual(saved)
    h.updateAgent.mockResolvedValue({ id })
    await patch(json({ handoff_rules: rules }, 'PATCH'), params)
    expect(h.updateAgent.mock.calls[0][2].handoff_rules).toEqual(saved)
  })
})

describe('buttons and ready-made messages (v1.5-d)', () => {
  const entry = { kind: 'template', ref_id: id, when_to_use: 'prices' }
  const put = (body: unknown) => putAssets(json(body, 'PUT'), params)
  beforeEach(() => { vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true') })
  afterEach(() => vi.unstubAllEnvs())

  it('offers and saves the choice only while the switch is on', async () => {
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    h.updateAgent.mockResolvedValue({ id })
    expect((await (await list()).json()).rich_replies_available).toBe(true)
    await patch(json({ rich_replies: true }, 'PATCH'), params)
    expect(h.updateAgent).toHaveBeenLastCalledWith(tenant, id, { rich_replies: true })
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    expect(await (await list()).json()).not.toHaveProperty('rich_replies_available')
    expect((await patch(json({ rich_replies: true }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent.mock.calls.at(-1)?.[2]).not.toHaveProperty('rich_replies')
  })

  it('the list is 404 before the session is read while the switch is off', async () => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    expect((await getAssets(new Request('http://local'), params)).status).toBe(404)
    expect((await put({ assets: [] })).status).toBe(404)
    expect(h.requireRole).not.toHaveBeenCalled()
  })

  it('any member reads, an admin writes, rate limited, with stable refusals', async () => {
    assets.list.mockResolvedValue({ assets: [], max: 10 })
    assets.replace.mockResolvedValue({ assets: [], max: 10, available: [] })
    const res = await getAssets(new Request('http://local'), params)
    expect(h.requireRole).toHaveBeenLastCalledWith('viewer')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(assets.list).toHaveBeenCalledWith(tenant, id)

    expect((await put({ assets: [entry] })).status).toBe(200)
    expect(h.requireRole).toHaveBeenLastCalledWith('admin')
    expect(assets.replace).toHaveBeenCalledWith(tenant, id, { assets: [entry] })
    expect((await put({ assets: [{ ...entry, name: 'x' }] })).status).toBe(400)
    // A file is a kind the API knows only while AI_MEDIA_REPLIES_ENABLED is on.
    const file = { kind: 'document', ref_id: entry.ref_id, when_to_use: '' }
    expect((await put({ assets: [file] })).status).toBe(400)
    expect(assets.replace).toHaveBeenCalledTimes(1)
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true')
    expect((await put({ assets: [file] })).status).toBe(200)
    expect((await put({ assets: Array.from({ length: 11 }, (_, i) => ({ ...file, ref_id: `33333333-3333-4333-8333-3333333333${10 + i}` })) })).status).toBe(400)
    assets.replace.mockClear()
    expect((await put({ assets: [entry] })).status).toBe(200)
    h.rate.mockReturnValueOnce({ success: false })
    expect((await put({ assets: [] })).status).toBe(429)
    refuse(403)
    expect((await put({ assets: [] })).status).toBe(403)
    expect(assets.replace).toHaveBeenCalledTimes(1)
    assets.replace.mockRejectedValueOnce(new AgentError('asset_unavailable'))
    const refused = await put({ assets: [entry] })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: 'asset_unavailable', error: expect.stringContaining('cannot send') })
  })
})

describe('payment links and the follow-up (v1.5-g)', () => {
  const on = () => { vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true'); vi.stubEnv('AI_SELLING_ENABLED', 'true'); vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true') }
  afterEach(() => vi.unstubAllEnvs())

  it('with the switch off: the list has neither flag nor currency, and both fields are dropped from create and edit', async () => {
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    const body = await (await list()).json()
    expect(body).not.toHaveProperty('order_taking_available')
    expect(body).not.toHaveProperty('store_currency')
    h.createAgent.mockResolvedValue({ id })
    await create(json({ name: 'A', instructions: 'B', order_max_minor: 5000, sales_followup_text: 'Hi' }))
    expect(h.createAgent.mock.calls[0][1]).not.toHaveProperty('order_max_minor')
    expect(h.createAgent.mock.calls[0][1]).not.toHaveProperty('sales_followup_text')
    h.updateAgent.mockResolvedValue({ id })
    expect((await patch(json({ order_max_minor: 5000, sales_followup_text: 'Hi' }, 'PATCH'), params)).status).toBe(200)
    expect(h.updateAgent.mock.calls.at(-1)?.[2]).toEqual({})
  })

  it('with it on: offered with the store currency, saved, and an explicit null or empty text clears', async () => {
    on()
    h.listAgents.mockResolvedValue({ agents: [], profile_saved: false })
    expect(await (await list()).json()).toMatchObject({ order_taking_available: true, store_currency: 'INR' })
    h.updateAgent.mockResolvedValue({ id })
    await patch(json({ order_max_minor: 5000, sales_followup_text: '  Still want it?  ' }, 'PATCH'), params)
    expect(h.updateAgent).toHaveBeenLastCalledWith(tenant, id, { order_max_minor: 5000, sales_followup_text: 'Still want it?' })
    await patch(json({ order_max_minor: null, sales_followup_text: '' }, 'PATCH'), params)
    expect(h.updateAgent).toHaveBeenLastCalledWith(tenant, id, { order_max_minor: null, sales_followup_text: null })
  })

  it.each([
    ['a zero limit', { order_max_minor: 0 }],
    ['a negative limit', { order_max_minor: -5 }],
    ['a fractional limit', { order_max_minor: 1.5 }],
    ['a limit over the cap', { order_max_minor: 1_000_000_000_001 }],
    ['a text over 300 characters', { sales_followup_text: 'x'.repeat(301) }],
  ])('refuses %s', async (_label, body) => {
    on()
    expect((await patch(json(body, 'PATCH'), params)).status).toBe(400)
    expect(h.updateAgent).not.toHaveBeenCalled()
  })

  it('only an admin may save them', async () => {
    on()
    refuse(403)
    expect((await patch(json({ order_max_minor: 5000 }, 'PATCH'), params)).status).toBe(403)
    refuse(403)
    expect((await create(json({ name: 'A', instructions: 'B', order_max_minor: 5000 }))).status).toBe(403)
    expect(h.updateAgent).not.toHaveBeenCalled()
    expect(h.createAgent).not.toHaveBeenCalled()
  })
})
