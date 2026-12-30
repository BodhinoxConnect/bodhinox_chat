// GET  /api/ai/agents — the workspace's AI agents in answering order (any member). An admin's
//   first visit creates the default agent (the original single agent). Admins also get each
//   agent's last-30-day numbers from the AI activity log.
//   200 { agents: [{ id, name, role, instructions, tone, channels, hours: { mode, from, to },
//         handoff_rules, enabled, is_default, position, stats: { handled, solved } | null }], profile_saved,
//         fallback_available (the hand-over message and "hand the chat to" can be set: AI_FALLBACK_MESSAGE_ENABLED),
//         voice_notes? ('ready' | 'transcripts_off': the workspace does not write voice notes out), and answer_voice_notes on
//         each agent, only while AI_VOICE_REPLIES_ENABLED is on; rich_replies_available: true and rich_replies on each
//         agent, only while AI_RICH_REPLIES_ENABLED is on; selling_available: true and selling on each agent, only while
//         AI_SELLING_ENABLED is on; order_taking_available: true, store_currency (the store's currency or null) and
//         order_max_minor and sales_followup_text on each agent, only while AI_ORDER_TAKING_ENABLED is on (v1.5-g),
//         webchat_available: true only while WEBCHAT_AI_ENABLED is on (an agent may answer in the website chat, v1.5-i),
//         messenger_available: true only while MESSENGER_AUTOMATION_ENABLED is on (v2.3-g) }
// POST /api/ai/agents — add an agent, switched off (admin, rate limited, audited 'ai.agent_created').
//   { name, instructions, role?, tone?, channels?, hours?, handoff_rules?, answer_voice_notes? (ignored while
//   AI_VOICE_REPLIES_ENABLED is off), rich_replies? (ignored while AI_RICH_REPLIES_ENABLED is off),
//   selling? (ignored while AI_SELLING_ENABLED is off), order_max_minor? (positive minor units, null = off) and
//   sales_followup_text? (1 to 300 characters, empty or null = none), both ignored while AI_ORDER_TAKING_ENABLED is off, enabled? }
//   channels may include 'webchat' only while WEBCHAT_AI_ENABLED is on (dropped otherwise; nothing left = 400), and 'messenger' only
//   while MESSENGER_AUTOMATION_ENABLED is on; an agent still answers a Page only when it is chosen for it (PATCH /api/ai/channels).
//   201 { agent }; 400 invalid; 409 name taken or 20 agents already.
// Session, current membership and role (requireRole), and CSRF/origin for mutations (the proxy) are enforced.

import { NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { createAgent, listAgents, parseAgentInput } from '@/lib/ai/agents'
import { agentErrorResponse, NO_STORE } from '@/lib/ai/agents-http'
import { aiFallbackMessageEnabled } from '@/lib/ai/fallback-flag'
import { aiOrderTakingEnabled, aiRichRepliesEnabled, aiSellingEnabled } from '@/lib/ai/rich-replies-flag'
import { transcriptsAvailable } from '@/lib/ai/transcribe/repo'
import { voiceRepliesEnabled } from '@/lib/ai/voice-flag'
import { withTenant } from '@/lib/db/tenant'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import { webchatAiEnabled } from '@/lib/webchat/config'

export async function GET() {
  try {
    const ctx = await requireRole('viewer')
    const tenant = tenantOf(ctx)
    return NextResponse.json({
      ...await listAgents(tenant), fallback_available: aiFallbackMessageEnabled(),
      ...(webchatAiEnabled() ? { webchat_available: true } : {}),
      ...(messengerAutomationEnabled() ? { messenger_available: true } : {}),
      ...(voiceRepliesEnabled() ? { voice_notes: await withTenant(tenant, (tx) => transcriptsAvailable(tx, tenant.accountId)) ? 'ready' : 'transcripts_off' } : {}),
      ...(aiRichRepliesEnabled() ? { rich_replies_available: true } : {}),
      ...(aiSellingEnabled() ? { selling_available: true } : {}),
      ...(aiOrderTakingEnabled() ? { order_taking_available: true, store_currency: await withTenant(tenant, async (tx) =>
        (await tx.$queryRaw<{ currency: string | null }[]>`SELECT currency FROM commerce_settings WHERE account_id=${tenant.accountId}::uuid`)[0]?.currency ?? null) } : {}),
    }, { headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = await checkRateLimit(`ai-agents:write:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    const input = parseAgentInput(await request.json().catch(() => null), true)
    return NextResponse.json({ agent: await createAgent(tenantOf(ctx), input) }, { status: 201, headers: NO_STORE })
  } catch (error) {
    return agentErrorResponse(error)
  }
}
