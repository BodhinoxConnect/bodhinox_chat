// Which provider, model and key answer for a workspace (managed AI PR 5; design B "Provider resolution").
//
//   1. Deployment switch (AI_ENABLED) off: not available.
//   2. No ai_configs row, or the master switch is_active off (unless requireActive: false, the
//      playground and the writers): not available.
//   3. key_mode 'own' with a usable key: the workspace's provider, model and key (Gemini: the
//      server's GEMINI_API_KEY). Never falls back to the platform key: a failing own key hands the
//      chat to a person.
//   4. key_mode 'managed': the platform chat settings (platformAiRuntime('chat'): the console row or
//      the PLATFORM_AI_CHAT_* environment fallback), when the plan includes ai_assistant. Never
//      switches to another model: a failing platform key hands the chat to a person and records a
//      platform alert (./platform-alert).
//   5. Otherwise (own without a key, managed without platform settings or plan): not configured.
//
// The result carries keySource into metering: 'workspace' calls cost no AI credits (budget.ts) and
// every usage row records whose key actually ran. Server only: the result holds plain keys.

import type { DataClient } from '@/lib/data/types'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { getEntitlements } from '@/lib/billing/entitlements'
import { platformAiRuntime } from '@/lib/platform/ai'
import { decrypt } from '@/lib/whatsapp/encryption'
import { geminiApiKey } from './gemini-key'
import { aiDeploymentEnabled } from './gate'
import { logAiEvent } from './log'
import type { AiConfig, AiKeyMode, AiProvider } from './types'

interface AiConfigRow {
  provider: AiProvider
  model: string
  base_url: string | null
  api_key: string | null
  system_prompt: string | null
  is_active: boolean
  auto_reply_enabled: boolean
  instagram_auto_reply_enabled: boolean | null
  /** v1.5-i (20270301200000); absent in older test fixtures. */
  webchat_auto_reply_enabled?: boolean | null
  /** v2.3-g (20270416100300); absent in older test fixtures. */
  messenger_auto_reply_enabled?: boolean | null
  auto_reply_max_per_conversation: number
  handoff_agent_id: string | null
  embeddings_api_key: string | null
  /** Absent on rows read before the column existed (and in older test fixtures): 'own'. */
  key_mode?: AiKeyMode | null
}

const CONFIG_COLUMNS =
  'provider, model, base_url, api_key, system_prompt, is_active, auto_reply_enabled, instagram_auto_reply_enabled, webchat_auto_reply_enabled, messenger_auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key, key_mode'

/** Whether the workspace's plan includes the AI assistant (read on the worker client, inside its tenant). */
async function planIncludesAi(accountId: string): Promise<boolean> {
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => (await getEntitlements(tx, accountId)).features.ai_assistant === true,
      getWorkerPrisma())
  } catch (error) {
    logAiEvent({ feature: 'config', reason: 'plan_read_failed', accountId, error })
    return false
  }
}

/** The stored embeddings key (legacy; used only while the platform has no embedding key). Never throws. */
function embeddingsKeyOf(row: AiConfigRow, accountId: string): string | null {
  if (!row.embeddings_api_key) return null
  try {
    return decrypt(row.embeddings_api_key)
  } catch {
    // A rotated or mismatched ENCRYPTION_KEY: semantic search stays off until the key is re-entered.
    logAiEvent({ feature: 'config', reason: 'embeddings_key_undecryptable', accountId })
    return null
  }
}

/**
 * The account's AI runtime for *use*, or null when AI is not available (steps above). Works with any
 * client: the RLS-scoped request client or the webhook's admin client (the row is the account's own).
 * Throws only when the workspace's stored chat key cannot be decrypted (a mismatched ENCRYPTION_KEY),
 * so that distinct failure surfaces rather than looking like "not configured".
 */
export async function resolveAiRuntime(
  db: DataClient,
  accountId: string,
  opts: { requireActive?: boolean } = {},
): Promise<AiConfig | null> {
  const { requireActive = true } = opts
  if (!aiDeploymentEnabled()) return null
  const { data, error } = await db.from('ai_configs').select(CONFIG_COLUMNS).eq('account_id', accountId).maybeSingle()
  if (error) throw error
  if (!data) return null
  const row = data as AiConfigRow
  if (requireActive && !row.is_active) return null

  const shared = {
    accountId,
    systemPrompt: row.system_prompt,
    isActive: row.is_active,
    autoReplyEnabled: row.auto_reply_enabled,
    instagramAutoReplyEnabled: row.instagram_auto_reply_enabled === true,
    webchatAutoReplyEnabled: row.webchat_auto_reply_enabled === true,
    messengerAutoReplyEnabled: row.messenger_auto_reply_enabled === true,
    autoReplyMaxPerConversation: row.auto_reply_max_per_conversation,
    handoffAgentId: row.handoff_agent_id,
    embeddingsApiKey: embeddingsKeyOf(row, accountId),
  }

  if (row.key_mode === 'managed') {
    const platform = await platformAiRuntime('chat')
    if (!platform || !(await planIncludesAi(accountId))) return null
    return {
      ...shared, provider: platform.provider, model: platform.model, baseUrl: platform.baseUrl, apiKey: platform.apiKey,
      previousApiKey: platform.previousApiKey, keySource: 'platform', keyMode: 'managed',
    }
  }

  // Own: Gemini runs on the server environment's key; the other providers on the workspace's key.
  const apiKey = row.provider === 'gemini' ? geminiApiKey() : row.api_key ? decrypt(row.api_key) : ''
  if (!apiKey) return null
  return {
    ...shared, provider: row.provider, model: row.model, baseUrl: row.base_url, apiKey,
    keySource: row.provider === 'gemini' ? 'platform' : 'workspace', keyMode: 'own',
  }
}

/** What Setup shows for Bodhinox AI. Never a key or a model price. */
/**
 * Does this ai_configs row have a key the runtime can use (ignoring the master switch and the plan)?
 * Bodhinox AI: the platform chat settings exist. Own: the stored key, or the Gemini server key.
 * The same rule as resolveAiRuntime, for status lines that read the row themselves.
 */
export async function keyConfigured(row: { provider: string; key_mode?: string | null; has_key: boolean } | null): Promise<boolean> {
  if (!row || !aiDeploymentEnabled()) return false
  if (row.key_mode === 'managed') return !!(await platformAiRuntime('chat'))
  return row.provider === 'gemini' ? !!geminiApiKey() : row.has_key
}

export interface ManagedAiSummary {
  /** The platform has chat settings and the plan includes the AI assistant. */
  available: boolean
  /** The platform chat provider (the sub-processor named in Setup), or null when there is none. */
  provider: 'openai' | 'anthropic' | 'openai_compatible' | null
  /** The plan's monthly AI credits (ai_messages); null when unlimited. */
  planCredits: number | null
  includesAi: boolean
}

/** Whether Bodhinox AI could answer for this workspace now, and the plan's credits. Reads no workspace key. */
export async function managedAiSummary(accountId: string): Promise<ManagedAiSummary> {
  const platform = aiDeploymentEnabled() ? await platformAiRuntime('chat') : null
  let includesAi = false
  let planCredits: number | null = null
  try {
    const e = await withTenant({ accountId, role: 'owner' }, (tx) => getEntitlements(tx, accountId), getWorkerPrisma())
    includesAi = e.features.ai_assistant === true
    planCredits = e.limits.ai_messages
  } catch (error) {
    logAiEvent({ feature: 'config', reason: 'plan_read_failed', accountId, error })
  }
  return { available: !!platform && includesAi, provider: platform?.provider ?? null, planCredits, includesAi }
}
