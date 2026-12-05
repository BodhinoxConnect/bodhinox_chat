// Which provider, model and key embed the knowledge base (managed AI PR 4).
//
// Embeddings always use the platform's embedding settings (platformAiRuntime('embedding'): the console
// row, or the PLATFORM_AI_EMBEDDING_* environment fallback), independent of the workspace's AI master
// switch; usage rows say key_source 'platform'.
//
// Transition: while the platform has no embedding key (no active row and no environment fallback), a
// workspace that saved its own embeddings key before this change keeps using it (key_source
// 'workspace', model text-embedding-3-small), so semantic search does not stop on deploy. A platform
// key that fails is never swapped for a workspace key: search falls back to keywords (knowledge.ts).
// A workspace only ever reads its own ai_configs row (tenant-scoped client), so it never uses another
// workspace's key.

import type { DataClient } from '@/lib/data/types'
import { platformAiRuntime } from '@/lib/platform/ai'
import { loadEmbeddingsKey } from './config'
import { EMBEDDING_MODEL, type EmbeddingTarget } from './embeddings'
import { aiDeploymentEnabled } from './gate'

export interface EmbeddingRuntime extends EmbeddingTarget {
  /** For the usage row's price lookup: 'openai' or 'openai_compatible'. */
  provider: string
  model: string
  baseUrl: string | null
  previousApiKey: string | null
  keySource: 'platform' | 'workspace'
}

/** The platform's embedding settings, or null when it has none (or the deployment switch is off). */
export async function platformEmbeddingRuntime(): Promise<EmbeddingRuntime | null> {
  if (!aiDeploymentEnabled()) return null
  const p = await platformAiRuntime('embedding')
  if (!p) return null
  return { provider: p.provider, apiKey: p.apiKey, previousApiKey: p.previousApiKey, model: p.model, baseUrl: p.baseUrl, keySource: 'platform' }
}

/** A workspace's own (already decrypted) embeddings key as a runtime: OpenAI, text-embedding-3-small. */
export function workspaceEmbeddingRuntime(key: string | null): EmbeddingRuntime | null {
  return key ? { provider: 'openai', apiKey: key, previousApiKey: null, model: EMBEDDING_MODEL, baseUrl: null, keySource: 'workspace' } : null
}

/** The platform's settings; the workspace key only when the platform has none. */
export async function resolveEmbeddingRuntime(workspaceKey: string | null): Promise<EmbeddingRuntime | null> {
  if (!aiDeploymentEnabled()) return null
  return (await platformEmbeddingRuntime()) ?? workspaceEmbeddingRuntime(workspaceKey)
}

/**
 * Same as resolveEmbeddingRuntime, reading the workspace's stored key only when the platform has none.
 * corrupt: the platform has none and the workspace's stored key cannot be decrypted.
 */
export async function loadEmbeddingRuntime(db: DataClient, accountId: string):
  Promise<{ runtime: EmbeddingRuntime | null; corrupt: boolean }> {
  if (!aiDeploymentEnabled()) return { runtime: null, corrupt: false }
  const platform = await platformEmbeddingRuntime()
  if (platform) return { runtime: platform, corrupt: false }
  const { key, corrupt } = await loadEmbeddingsKey(db, accountId).catch(() => ({ key: null, corrupt: false }))
  return { runtime: workspaceEmbeddingRuntime(key), corrupt }
}
