import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { requirePlanFeature } from '@/lib/billing/feature-gate'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadEmbeddingRuntime } from '@/lib/ai/embedding-runtime'
import { ingestDocument } from '@/lib/ai/knowledge'
import { queueReindexAllSources } from '@/lib/ai/knowledge-sources'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/ai/knowledge/reindex  (admin+)
 *
 * Re-chunk and re-embed the account's knowledge: a repair action (Knowledge
 * → More → Reindex). Embeddings use the platform's embedding settings, or,
 * while the platform has none, the workspace's own stored key; no workspace
 * key is needed once the platform has one. A platform model change re-indexes
 * on its own (ai.embedding_reindex); this recovers documents whose indexing
 * failed earlier.
 *
 * Manual documents (no source) are re-indexed here. Documents that
 * belong to a knowledge source (crawled pages, files, text, learned
 * answers) are re-indexed by the 'ai.crawl_source' worker: one run per
 * source that is not already running is queued, durably, before the
 * response, so this request never loops over crawled pages or races a
 * run on the same documents. Without embeddings nothing is done: the
 * stored chunks already serve keyword search.
 */
export async function POST() {
  try {
    const { db, accountId, userId, role } = await requireRole('admin')
    const limit = await checkRateLimit(`ai-kb-reindex:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    await requirePlanFeature({ accountId, userId, role }, 'ai_assistant')

    const { runtime: embedding, corrupt } = await loadEmbeddingRuntime(db, accountId)
    // The whole point of Reindex is to (re)build embeddings — so if a
    // workspace key is stored but can't be decrypted (and the platform has
    // none), don't quietly do a lexical-only pass and report success.
    if (corrupt) {
      return NextResponse.json(
        {
          success: false,
          reindexed: 0,
          error:
            t('ai.knowledge.reindexKeyCorrupt'),
        },
        { status: 200 },
      )
    }

    if (!embedding) {
      return NextResponse.json({ success: false, reindexed: 0, error: t('ai.knowledge.reindexUnavailable') }, { status: 200 })
    }

    const queuedSources = await queueReindexAllSources({ accountId, userId, role })

    const { data: docs, error } = await db
      .from('ai_knowledge_documents')
      .select('id, content')
      .eq('account_id', accountId)
      .is('source_id', null)
    if (error) {
      console.error('[ai/knowledge/reindex] fetch error:', error)
      return NextResponse.json(
        { error: t('ai.knowledge.loadDocsFailed') },
        { status: 500 },
      )
    }

    let reindexed = 0
    for (const doc of docs ?? []) {
      try {
        await ingestDocument(db, accountId, { embedding }, doc.id, doc.content)
        reindexed += 1
      } catch (err) {
        // Stop at the first failure (e.g. an embeddings rate limit) and report how far it got.
        // A platform key's provider message is not the workspace's to act on.
        const message = err instanceof AiError && embedding.keySource === 'workspace' ? err.message : t('ai.knowledge.indexingFailed')
        console.error(`[ai/knowledge/reindex] doc ${doc.id} failed:`, err instanceof Error ? err.name : 'unknown')
        return NextResponse.json(
          {
            success: false,
            reindexed,
            queuedSources,
            total: (docs ?? []).length,
            error: t('ai.knowledge.reindexPartial', { reindexed, message }),
          },
          { status: 200 },
        )
      }
    }

    return NextResponse.json({ success: true, reindexed, queuedSources })
  } catch (err) {
    return toErrorResponse(err)
  }
}
