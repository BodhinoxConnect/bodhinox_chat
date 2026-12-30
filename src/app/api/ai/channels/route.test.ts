import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rate: vi.fn(),
  getAiChannels: vi.fn(),
  setAccountAgent: vi.fn(),
  setAgentAccount: vi.fn(),
  setAiActive: vi.fn(),
  setWebchatAi: vi.fn(),
  setMessengerAi: vi.fn(),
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
vi.mock('@/lib/ai/agent-accounts', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/agent-accounts')>()),
  getAiChannels: h.getAiChannels, setAccountAgent: h.setAccountAgent, setAgentAccount: h.setAgentAccount, setAiActive: h.setAiActive, setWebchatAi: h.setWebchatAi, setMessengerAi: h.setMessengerAi,
}))

import { GET, PATCH } from './route'
import { GET as getAgentAccounts, PUT as putAgentAccount } from '../agents/[id]/accounts/route'
import { AgentError } from '@/lib/ai/agents'

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' }
const tenant = { accountId: ctx.accountId, userId: ctx.userId, role: 'admin' }
const agentId = '33333333-3333-4333-8333-333333333333'
const number = '44444444-4444-4444-8444-444444444444'
const params = { params: Promise.resolve({ id: agentId }) }
const req = (body: unknown, method = 'PATCH') => new Request('http://local/api/ai/channels', { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const view = { agents: [{ id: agentId }], accounts: [], bindings: [] }

beforeEach(() => {
  h.requireRole.mockResolvedValue(ctx)
  h.rate.mockReturnValue({ success: true })
  h.getAiChannels.mockResolvedValue(view)
  h.setAccountAgent.mockResolvedValue(view)
  h.setAgentAccount.mockResolvedValue(view)
  h.setAiActive.mockResolvedValue(view)
  h.setWebchatAi.mockResolvedValue(view)
  h.setMessengerAi.mockResolvedValue(view)
})
afterEach(() => vi.clearAllMocks())

describe('/api/ai/channels', () => {
  it('reads for any member inside the caller tenant, never cached', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('viewer')
    expect(h.getAiChannels).toHaveBeenCalledWith(tenant)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('writes only as an admin, rate limited, with a fixed body', async () => {
    expect((await PATCH(req({ channel: 'whatsapp', account_id: number, agent_id: agentId }))).status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.setAccountAgent).toHaveBeenCalledWith(tenant, { channel: 'whatsapp', account_id: number }, agentId)
    expect((await PATCH(req({ channel: 'instagram', account_id: number, agent_id: null }))).status).toBe(200)
    expect(h.setAccountAgent).toHaveBeenLastCalledWith(tenant, { channel: 'instagram', account_id: number }, null)
    expect((await PATCH(req({ ai_active: false }))).status).toBe(200)
    expect(h.setAiActive).toHaveBeenCalledWith(tenant, false)

    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('no'), { status: 403 }))
    expect((await PATCH(req({ ai_active: true }))).status).toBe(403)
    h.rate.mockReturnValueOnce({ success: false })
    expect((await PATCH(req({ ai_active: true }))).status).toBe(429)
    expect(h.setAiActive).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ channel: 'whatsapp', account_id: number, agent_id: agentId, account: 'other' }],
    [{ channel: 'sms', account_id: number, agent_id: agentId }],
    [{ channel: 'whatsapp', account_id: 'not-a-uuid', agent_id: agentId }],
    [{ channel: 'whatsapp', account_id: number, agent_id: 'x' }],
    [{ ai_active: 'yes' }],
    [{ ai_active: true, channel: 'whatsapp' }],
    [[]],
  ])('refuses %j before any write', async (body) => {
    const res = await PATCH(req(body))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('invalid_input')
    expect(h.setAccountAgent).not.toHaveBeenCalled()
    expect(h.setAiActive).not.toHaveBeenCalled()
  })

  it('maps refusals to stable codes', async () => {
    h.setAccountAgent.mockRejectedValueOnce(new AgentError('account_disconnected'))
    const res = await PATCH(req({ channel: 'whatsapp', account_id: number, agent_id: agentId }))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('account_disconnected')
  })
})

describe('/api/ai/agents/:id/accounts', () => {
  it('reads for any member, 404 for an agent of another workspace', async () => {
    expect((await getAgentAccounts(new Request('http://local'), params)).status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('viewer')
    h.getAiChannels.mockResolvedValueOnce({ ...view, agents: [] })
    expect((await getAgentAccounts(new Request('http://local'), params)).status).toBe(404)
  })

  it('writes one agent on one account as an admin, with a fixed body', async () => {
    expect((await putAgentAccount(req({ channel: 'whatsapp', account_id: number, on: false }, 'PUT'), params)).status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.setAgentAccount).toHaveBeenCalledWith(tenant, agentId, { channel: 'whatsapp', account_id: number }, false)
    expect((await putAgentAccount(req({ channel: 'whatsapp', account_id: number, on: 'yes' }, 'PUT'), params)).status).toBe(400)
    expect((await putAgentAccount(req({ channel: 'whatsapp', account_id: number, on: true, enabled: true }, 'PUT'), params)).status).toBe(400)
    expect(h.setAgentAccount).toHaveBeenCalledTimes(1)
  })
})

describe('/api/ai/channels website chat switch (v1.5-i)', () => {
  beforeEach(() => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_AI_ENABLED', 'true') })
  afterEach(() => vi.unstubAllEnvs())
  it.each([[true], [false]])('with WEBCHAT_AI_ENABLED off, { webchat_ai: %s } answers 400 invalid_input as before, with no write', async (on) => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', '')
    const res = await PATCH(req({ webchat_ai: on }))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('invalid_input')
    expect(h.setWebchatAi).not.toHaveBeenCalled()
  })
  it('turns it on or off as an admin, rate limited, with a fixed body', async () => {
    expect((await PATCH(req({ webchat_ai: true }))).status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.setWebchatAi).toHaveBeenCalledWith(tenant, true)
    h.rate.mockReturnValueOnce({ success: false })
    expect((await PATCH(req({ webchat_ai: false }))).status).toBe(429)
    expect(h.setWebchatAi).toHaveBeenCalledTimes(1)
  })
  it.each([[{ webchat_ai: 'on' }], [{ webchat_ai: true, ai_active: true }], [{ webchat_ai: null }]])('refuses %j before any write', async (body) => {
    const res = await PATCH(req(body))
    expect(res.status).toBe(400)
    expect(h.setWebchatAi).not.toHaveBeenCalled()
  })
  it('maps refusals to stable codes', async () => {
    h.setWebchatAi.mockRejectedValueOnce(new AgentError('not_configured'))
    const res = await PATCH(req({ webchat_ai: true }))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('not_configured')
  })
})

describe('/api/ai/channels Messenger switch (v2.3-g)', () => {
  beforeEach(() => { vi.stubEnv('MESSENGER_ENABLED', 'true'); vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'true') })
  afterEach(() => vi.unstubAllEnvs())
  it('does not know the switch or the channel while the server switch is off', async () => {
    vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '')
    for (const body of [{ messenger_ai: true }, { channel: 'messenger', account_id: number, agent_id: agentId }])
      expect((await PATCH(req(body))).status).toBe(400)
    expect(h.setMessengerAi).not.toHaveBeenCalled()
    expect(h.setAccountAgent).not.toHaveBeenCalled()
  })
  it('turns it on or off as an admin, with a fixed body, and names a Page like any other account', async () => {
    expect((await PATCH(req({ messenger_ai: true }))).status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.setMessengerAi).toHaveBeenCalledWith(tenant, true)
    expect((await PATCH(req({ channel: 'messenger', account_id: number, agent_id: agentId }))).status).toBe(200)
    expect(h.setAccountAgent).toHaveBeenCalledWith(tenant, { channel: 'messenger', account_id: number }, agentId)
  })
  it.each([[{ messenger_ai: 'on' }], [{ messenger_ai: true, ai_active: true }], [{ messenger_ai: null }]])('refuses %j before any write', async (body) => {
    expect((await PATCH(req(body))).status).toBe(400)
    expect(h.setMessengerAi).not.toHaveBeenCalled()
  })
  it('a member who is not an admin changes nothing; refusals keep their code', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('no'), { status: 403 }))
    expect((await PATCH(req({ messenger_ai: true }))).status).toBe(403)
    expect(h.setMessengerAi).not.toHaveBeenCalled()
    h.setMessengerAi.mockRejectedValueOnce(new AgentError('not_configured'))
    expect((await (await PATCH(req({ messenger_ai: true }))).json()).code).toBe('not_configured')
  })
})
