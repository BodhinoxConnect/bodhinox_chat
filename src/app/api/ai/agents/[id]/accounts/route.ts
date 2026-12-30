// GET /api/ai/agents/:id/accounts — where this agent answers (any member): the same view as
//   GET /api/ai/channels; the editor reads this agent's rows from it. 200 { view }; 404 unknown agent.
// PUT /api/ai/agents/:id/accounts — { channel, account_id, on } (admin, rate limited, audited
//   'ai.agent_accounts_updated'): this agent answers on that number, Instagram account or (channel 'messenger', v2.3-g) Facebook Page, or not.
//   200 { view }; 400; 404 another workspace's agent or account; 409 not set up or disconnected.
// Session and CSRF for mutations are enforced by the proxy.

import { NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { AgentError, isAgentId } from '@/lib/ai/agents'
import { getAiChannels, parseTarget, setAgentAccount } from '@/lib/ai/agent-accounts'
import { agentErrorResponse, NO_STORE } from '@/lib/ai/agents-http'

type Params = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer')
    const id = (await params).id
    if (!isAgentId(id)) throw new AgentError('not_found')
    const view = await getAiChannels(tenantOf(ctx))
    if (!view.agents.some((a) => a.id === id)) throw new AgentError('not_found')
    return NextResponse.json({ view }, { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin')
    const limit = await checkRateLimit(`ai-agents:write:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'account_id,channel,on'
      || typeof body.on !== 'boolean') throw new AgentError('invalid_input')
    const view = await setAgentAccount(tenantOf(ctx), (await params).id, parseTarget(body), body.on)
    return NextResponse.json({ view }, { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}
