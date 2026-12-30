// GET   /api/ai/channels — where the AI answers (any member): the master switch, whether AI is set up,
//   every WhatsApp number, Instagram account and, while MESSENGER_AUTOMATION_ENABLED is on, Facebook Page (ids, names, connection state; never a token), the
//   agents and the per-account choices. 200 { view }. An admin's first visit creates the default agent.
// PATCH /api/ai/channels — admin, rate limited, audited. Exactly one of:
//   { ai_active: boolean }                                   the master switch
//   { channel, account_id, agent_id: uuid | null }           this agent alone answers the account, or nobody
//   { webchat_ai: boolean }                                  v1.5-i: the website chat AI switch (on needs WEBCHAT_AI_ENABLED
//                                                            and the plan's website chat, else 400; audited 'ai.webchat_toggled').
//                                                            With WEBCHAT_AI_ENABLED off it is an unknown body: 400 invalid_input.
//   { messenger_ai: boolean }                                v2.3-g: the Messenger AI switch (on needs the plan's Messenger and AI replies, else
//                                                            402; audited 'ai.messenger_toggled'). With MESSENGER_AUTOMATION_ENABLED off this body
//                                                            and channel 'messenger' are unknown: 400 invalid_input.
//   200 { view }; 400 invalid; 404 another workspace's agent or account; 409 not set up or disconnected.
// Session and CSRF for mutations are enforced by the proxy.

import { NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { AgentError, isAgentId } from '@/lib/ai/agents'
import { getAiChannels, parseTarget, setAccountAgent, setAiActive, setMessengerAi, setWebchatAi } from '@/lib/ai/agent-accounts'
import { agentErrorResponse, NO_STORE } from '@/lib/ai/agents-http'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import { webchatAiEnabled } from '@/lib/webchat/config'

export async function GET() {
  try {
    const ctx = await requireRole('viewer')
    return NextResponse.json({ view: await getAiChannels(tenantOf(ctx)) }, { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = await checkRateLimit(`ai-agents:write:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AgentError('invalid_input')
    const keys = Object.keys(body).sort().join(',')
    if (keys === 'ai_active') {
      if (typeof body.ai_active !== 'boolean') throw new AgentError('invalid_input')
      return NextResponse.json({ view: await setAiActive(tenantOf(ctx), body.ai_active) }, { headers: NO_STORE })
    }
    if (keys === 'webchat_ai' && webchatAiEnabled()) {
      if (typeof body.webchat_ai !== 'boolean') throw new AgentError('invalid_input')
      return NextResponse.json({ view: await setWebchatAi(tenantOf(ctx), body.webchat_ai) }, { headers: NO_STORE })
    }
    if (keys === 'messenger_ai' && messengerAutomationEnabled()) {
      if (typeof body.messenger_ai !== 'boolean') throw new AgentError('invalid_input')
      return NextResponse.json({ view: await setMessengerAi(tenantOf(ctx), body.messenger_ai) }, { headers: NO_STORE })
    }
    if (keys !== 'account_id,agent_id,channel') throw new AgentError('invalid_input')
    if (body.agent_id !== null && !isAgentId(body.agent_id)) throw new AgentError('invalid_input')
    const view = await setAccountAgent(tenantOf(ctx), parseTarget(body), body.agent_id as string | null)
    return NextResponse.json({ view }, { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}
