// GET /api/ai/agents/:id/assets — the saved messages, approved templates and files this agent may send (any member).
//   200 { assets: [{ id, kind: 'saved_message' | 'template', ref_id, name, category, preview, when_to_use, problem }],
//         max: 10, available? (admins: what can be added) }; 404 unknown agent.
//   While AI_MEDIA_REPLIES_ENABLED is on too: also kinds 'media' (picture) and 'document' (ref_id is the media library id;
//   never a storage key or address) and files_available: true.
// PUT /api/ai/agents/:id/assets — { assets: [{ kind, ref_id, when_to_use }] } replaces the whole list in this order
//   (admin, rate limited, audited 'ai.agent_assets_updated'). 200 the same view; 400 invalid_input (also for a file while files are off) or asset_unavailable
//   (a new message the AI cannot send); 404 another workspace's agent, saved message, template or file.
// Both are 404 while AI_RICH_REPLIES_ENABLED is off.
// Session and CSRF for mutations are enforced by the proxy.

import { NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { AgentError } from '@/lib/ai/agents'
import { listAgentAssets, parseAssetsInput, replaceAgentAssets } from '@/lib/ai/agent-assets'
import { agentErrorResponse, NO_STORE } from '@/lib/ai/agents-http'
import { aiRichRepliesEnabled } from '@/lib/ai/rich-replies-flag'

type Params = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: Params) {
  try {
    if (!aiRichRepliesEnabled()) throw new AgentError('not_found')
    const ctx = await requireRole('viewer')
    return NextResponse.json(await listAgentAssets(tenantOf(ctx), (await params).id), { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    if (!aiRichRepliesEnabled()) throw new AgentError('not_found')
    const ctx = await requireRole('admin')
    const limit = await checkRateLimit(`ai-agents:write:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    const input = parseAssetsInput(await request.json().catch(() => null))
    return NextResponse.json(await replaceAgentAssets(tenantOf(ctx), (await params).id, input), { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}
