// Re-index after a platform embedding model change (managed AI PR 4): worker job 'ai.embedding_reindex'.
//
// Queued by crm_platform_embedding_reindex_queue (migration 20270111000000_embedding_model) in the same
// transaction as the console's save, one job per workspace whose vectors another model made. Payload
// { model, generation, step, after? }. The job re-embeds, in document id order, every document that
// still has a chunk without a vector of `model`, a few documents per slice, then queues its next slice
// a few seconds later (throttled). A replayed slice finds the documents it already did up to date and
// skips them, so each document is embedded once per model. A job whose model is no longer the
// platform's current one (changed again, or turned off) ends without doing anything: the newer save
// queued its own jobs. Until a document is re-embedded, search finds it by keywords.
// Document text is never logged.

import { createAdminClient } from '@/lib/data/admin'
import type { DataClient } from '@/lib/data/types'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { clearPlatformAiCache } from '@/lib/platform/ai'
import { EMBEDDING_MODEL } from './embeddings'
import { platformEmbeddingRuntime, type EmbeddingRuntime } from './embedding-runtime'
import { ingestDocument } from './knowledge'

export const EMBEDDING_REINDEX_JOB = 'ai.embedding_reindex'
/** Documents per slice, and the pause before the next slice: a gentle, steady load on the provider. */
export const REINDEX_SLICE_DOCS = 10
export const REINDEX_SLICE_GAP_MS = 5_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/

interface Payload { model: string; generation: string; step: number; after: string | null }

export interface EmbeddingReindexDeps {
  prisma?: Parameters<typeof withTenant>[2]
  db?: DataClient
  /** The platform runtime; undefined reads it (fresh, not from the cache). */
  runtime?: EmbeddingRuntime | null
  ingest?: typeof ingestDocument
  now?: () => number
}

function parsePayload(raw: Record<string, unknown>): Payload {
  const { model, generation, step, after } = raw
  if (typeof model !== 'string' || !MODEL.test(model) || typeof generation !== 'string' || !/^\d{1,20}$/.test(generation)
    || !Number.isInteger(step) || (step as number) < 0
    || !(after === undefined || after === null || (typeof after === 'string' && UUID.test(after)))) {
    throw new Error('Invalid embedding re-index job payload')
  }
  return { model, generation, step: step as number, after: (after as string | null | undefined) ?? null }
}

export async function handleEmbeddingReindexJob(accountId: string, raw: Record<string, unknown>,
  deps: EmbeddingReindexDeps = {}): Promise<void> {
  if (!UUID.test(accountId)) throw new Error('Invalid embedding re-index job tenant')
  const job = parsePayload(raw)
  let runtime = deps.runtime
  if (runtime === undefined) {
    // Another server process may still hold the old settings; this read is fresh.
    clearPlatformAiCache('embedding')
    runtime = await platformEmbeddingRuntime()
  }
  if (!runtime || runtime.keySource !== 'platform' || runtime.model !== job.model) return

  const ctx: TenantContext = { accountId, role: 'owner' }
  const prisma = deps.prisma ?? getWorkerPrisma()
  const db = deps.db ?? createAdminClient(ctx)
  const ingest = deps.ingest ?? ingestDocument
  const docs = await withTenant(ctx, (tx) => tx.$queryRaw<{ id: string; content: string }[]>`
    SELECT d.id::text, d.content FROM ai_knowledge_documents d
    WHERE d.account_id = ${accountId}::uuid AND (${job.after}::uuid IS NULL OR d.id > ${job.after}::uuid)
      AND EXISTS (SELECT 1 FROM ai_knowledge_chunks c WHERE c.account_id = d.account_id AND c.document_id = d.id
        AND (c.embedding IS NULL OR COALESCE(c.embedding_model, ${EMBEDDING_MODEL}) <> ${job.model}))
    ORDER BY d.id LIMIT ${REINDEX_SLICE_DOCS}`, prisma)

  let failed = 0
  for (const doc of docs) {
    try {
      await ingest(db, accountId, { embedding: runtime }, doc.id, doc.content)
    } catch (err) {
      // The chunks are kept without vectors (found by keywords); later slices go on.
      failed += 1
      console.error('[ai embedding re-index] a document failed:', err instanceof Error ? err.name : 'unknown')
    }
  }
  // Every document of the slice failed: most likely the provider or the key. The queue retries this slice later.
  if (docs.length > 0 && failed === docs.length) throw new Error('Embedding re-index slice failed')
  if (docs.length < REINDEX_SLICE_DOCS) return

  const next = { model: job.model, generation: job.generation, step: job.step + 1, after: docs[docs.length - 1].id }
  const runAt = new Date((deps.now ?? Date.now)() + REINDEX_SLICE_GAP_MS)
  await withTenant(ctx, (tx) => tx.$executeRaw`
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES (${EMBEDDING_REINDEX_JOB}, ${accountId}::uuid, ${JSON.stringify(next)}::jsonb,
      ${`ai-embed-reindex:${accountId}:${job.generation}:${next.step}`}, ${runAt}, 5)
    ON CONFLICT (dedupe_key) DO NOTHING`, prisma)
}
