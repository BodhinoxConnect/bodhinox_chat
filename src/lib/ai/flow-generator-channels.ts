// ============================================================
// AI flow generator: which channels it may draft for (igp-f).
//
// Switch AI_FLOW_GENERATOR_INSTAGRAM_ENABLED (web only, default off). Off, or
// Instagram not configured on this deployment: the generator drafts for
// WhatsApp only, exactly as before, and POST /api/ai/generate-flow answers 503
// to channel 'instagram'. On: Instagram is offered to workspaces that have
// turned the Instagram channel on. The switch needs INSTAGRAM_ENABLED and a
// complete Instagram config as well (instagramAvailable).
// ============================================================

import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { getWorkspaceChannels } from '@/lib/channels/workspace'
import { instagramAvailable } from '@/lib/instagram/config'
import type { Channel } from '@/types'

type Env = Record<string, string | undefined>

export function aiFlowGeneratorInstagramEnabled(env: Env = process.env): boolean {
  return env.AI_FLOW_GENERATOR_INSTAGRAM_ENABLED?.trim() === 'true' && instagramAvailable(env)
}

/** The channels the caller's workspace may generate flows for; WhatsApp is always one. */
export async function generatorChannelsFor(tenant: TenantContext, env: Env = process.env): Promise<Channel[]> {
  if (!aiFlowGeneratorInstagramEnabled(env)) return ['whatsapp']
  const state = await withTenant(tenant, (tx) => getWorkspaceChannels(tx, tenant.accountId, env))
  return state.enabled.includes('instagram') ? ['whatsapp', 'instagram'] : ['whatsapp']
}

/** Why Instagram is not offered to a workspace the switch is on for: its plan lacks it, or the workspace turned it off. */
export async function instagramBlockReason(tenant: TenantContext, env: Env = process.env): Promise<'plan' | 'off'> {
  const state = await withTenant(tenant, (tx) => getWorkspaceChannels(tx, tenant.accountId, env))
  return state.channels.instagram.unavailableReason === 'plan' ? 'plan' : 'off'
}
