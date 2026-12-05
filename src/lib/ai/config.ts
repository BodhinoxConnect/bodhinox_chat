import type { DataClient } from '@/lib/data/types'
import { decrypt } from '@/lib/whatsapp/encryption'
import type { AiConfig } from './types'
import { resolveAiRuntime } from './runtime'
import { aiDeploymentEnabled } from './gate'
import { logAiEvent } from './log'

/**
 * The account's AI runtime for *use* (draft, auto-reply, flows, helpers, writers): the provider
 * resolution in ./runtime (resolveAiRuntime). Every caller goes through it, so key_mode 'managed'
 * runs on the platform chat settings and 'own' on the workspace's key, with no fallback between them.
 * Returns null when AI is not available; throws only when a stored workspace key cannot be decrypted.
 * The Playground and the writers pass requireActive:false so an admin can test before turning AI on.
 */
export function loadAiConfig(db: DataClient, accountId: string, opts: { requireActive?: boolean } = {}): Promise<AiConfig | null> {
  return resolveAiRuntime(db, accountId, opts)
}

/**
 * Why loadAiConfig returned null, for the activity log: 'ai_off' when the
 * master switch is off, 'not_configured' when it is on without a usable key.
 * null when the deployment switch is off, the workspace never saved AI
 * settings, or the read fails (nothing is recorded then). Reads no key.
 */
export async function aiUnavailableReason(db: DataClient, accountId: string): Promise<'ai_off' | 'not_configured' | null> {
  if (!aiDeploymentEnabled()) return null
  try {
    const { data, error } = await db.from('ai_configs').select('is_active').eq('account_id', accountId).maybeSingle()
    if (error || !data) return null
    return (data as { is_active: boolean }).is_active ? 'not_configured' : 'ai_off'
  } catch {
    return null
  }
}

/**
 * Load + decrypt just the embeddings key, independent of `is_active`.
 * Used by the knowledge-base ingest routes so the KB gets embedded (and
 * semantic search works) whenever an embeddings key is present, even if
 * the assistant's master switch is currently off.
 *
 * Returns `{ key, corrupt }`: `key` is null when there's no key OR it
 * can't be decrypted; `corrupt` distinguishes those cases so callers can
 * warn ("a key is set but unusable") rather than silently indexing
 * lexical-only and reporting success.
 */
export async function loadEmbeddingsKey(
  db: DataClient,
  accountId: string,
): Promise<{ key: string | null; corrupt: boolean }> {
  // Kill switch off: ingest stores chunks without embeddings (FTS still works).
  if (!aiDeploymentEnabled()) return { key: null, corrupt: false }
  const { data, error } = await db
    .from('ai_configs')
    .select('embeddings_api_key')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !data?.embeddings_api_key) return { key: null, corrupt: false }
  try {
    return { key: decrypt(data.embeddings_api_key), corrupt: false }
  } catch {
    logAiEvent({ feature: 'config', reason: 'embeddings_key_undecryptable', accountId })
    return { key: null, corrupt: true }
  }
}
