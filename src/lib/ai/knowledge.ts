import type { DataClient } from '@/lib/data/types'
import type { AiConfig, KnowledgeAudience, KnowledgeCitation } from './types'
import { chunkText } from './chunk'
import { embedTexts, toVectorLiteral, type EmbeddingUsage } from './embeddings'
import { resolveEmbeddingRuntime, type EmbeddingRuntime } from './embedding-runtime'
import { recordEmbeddingUsage } from './pricing'
import { retrievalOf, type RetrievalScores } from './confidence'
import { detectInjectionMarkers } from './safety/untrusted'
import { redactForProvider } from './safety/redact'

// ============================================================
// Knowledge base: ingest (chunk + optionally embed) and hybrid
// retrieve (with embeddings: semantic and keyword search merged by
// reciprocal rank fusion; without them: keyword search only).
//
// Retrieval is audience-aware (Phase 13): 'customer' returns only sources
// marked customer-facing and visible to agents, and drops chunks that carry
// prompt-injection markers; 'staff' returns what the calling member's role
// may read (the database refuses it on the worker).
//
// Embeddings use the platform's embedding settings (embedding-runtime.ts),
// or, while the platform has none, the workspace's own key. Each chunk
// records the model that made its vector (embedding_model); semantic search
// reads only vectors of the current model, so after a model change the
// chunks not re-indexed yet are found by keywords. Any embedding failure
// degrades to keyword search; it never fails a reply.
//
// Metering: every embedding call writes one ai_usage_log row (mode
// 'embedding'): one per ingested document and one per search query. It is
// cost only: never AI credits and never the workspace's AI tokens.
// key_source says whose key paid ('platform' or 'workspace').
// ============================================================

/**
 * What to embed with: a workspace's stored key (the transition fallback, used
 * only while the platform has no embedding key), or an already resolved
 * runtime (`embedding`, null for keyword-only).
 */
export type EmbeddingSource = Pick<AiConfig, 'embeddingsApiKey'> | { embedding: EmbeddingRuntime | null }

/** The runtime for a source: as given, or resolved (platform first). */
export async function embeddingRuntimeFor(source: EmbeddingSource): Promise<EmbeddingRuntime | null> {
  if ('embedding' in source) return source.embedding
  try {
    return await resolveEmbeddingRuntime(source.embeddingsApiKey)
  } catch {
    return null
  }
}

/** One usage row for an embedding call's billed tokens (also after a failed later batch). Never throws. */
async function meterEmbedding(accountId: string, runtime: EmbeddingRuntime, usage: EmbeddingUsage): Promise<void> {
  await recordEmbeddingUsage(accountId, { tokens: usage.tokens, model: runtime.model, keySource: runtime.keySource, provider: runtime.provider })
}

interface MatchRow {
  id: string
  content: string
  document_id?: string | null
  source_id?: string | null
  distance?: number
  rank?: number
}

/**
 * (Re)build the chunks for one document. Deletes the document's
 * existing chunks, re-chunks the content, and — when embeddings are
 * available — embeds each chunk and records the model. Runs under whatever
 * client the caller passes (service-role for ingest routes).
 *
 * Throws on embedding failure so the ingest route can report it; the
 * chunks are only written once embedding (if attempted) succeeds, so a
 * failed embed never leaves half-indexed rows.
 */
export async function ingestDocument(
  db: DataClient,
  accountId: string,
  config: EmbeddingSource,
  documentId: string,
  content: string,
): Promise<void> {
  const chunks = chunkText(content)
  const runtime = chunks.length ? await embeddingRuntimeFor(config) : null

  // Replace, don't append — re-ingest must be idempotent.
  const { error: delErr } = await db
    .from('ai_knowledge_chunks')
    .delete()
    .eq('document_id', documentId)
  if (delErr) throw delErr

  if (chunks.length === 0) return

  // Embed if a key is set, but DON'T let an embedding failure stop the
  // chunks from being stored: a failed embed must still leave the
  // document searchable lexically. We record the error and rethrow it
  // AFTER inserting (embedding-less) rows, so the route can warn
  // "semantic indexing failed" — which is now truthful, because lexical
  // search really does still work.
  let embeddings: number[][] | null = null
  let embedError: unknown = null
  if (runtime) {
    const usage: EmbeddingUsage = { tokens: 0 }
    try {
      embeddings = await embedTexts(runtime, chunks, usage)
    } catch (err) {
      embedError = err
    }
    await meterEmbedding(accountId, runtime, usage)
  }

  const rows = chunks.map((content, i) => ({
    document_id: documentId,
    account_id: accountId,
    chunk_index: i,
    content,
    embedding: embeddings ? toVectorLiteral(embeddings[i]) : null,
    embedding_model: embeddings && runtime ? runtime.model : null,
  }))

  const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows)
  if (insErr) throw insErr

  if (embedError) throw embedError
}

/** One retrieved chunk with its match scores and the document it came from. */
export interface ScoredKnowledgeChunk {
  id: string
  content: string
  /** Cosine distance from the semantic match (lower is closer), when semantic matched it. */
  distance?: number
  /** Rank from the lexical match (higher is better), when lexical matched it. */
  rank?: number
  document_id: string | null
  /** The knowledge source the document belongs to; null for legacy typed documents. */
  source_id: string | null
  title: string | null
  source_url: string | null
}

export interface ScoredKnowledge {
  chunks: ScoredKnowledgeChunk[]
  /** Every score the two searches returned (for assessConfidence); null when nothing matched. */
  retrieval: RetrievalScores | null
  /** What grounded the answer, one per chunk, for display next to it. */
  citations: KnowledgeCitation[]
}

interface RawMatches {
  matches: Array<Pick<ScoredKnowledgeChunk, 'id' | 'content' | 'document_id' | 'source_id' | 'distance' | 'rank'>>
  retrieval: RetrievalScores | null
}

/** Each search's candidates fused by reciprocal rank fusion (match_ai_knowledge_hybrid). */
export const HYBRID_CANDIDATES = 20
/** The rank-fusion constant: score = Σ 1 / (RRF_K + rank). */
export const RRF_K = 60

/** One row of the hybrid search: both raw scores and the chunk's position in each list (1 = best). */
export interface HybridRow extends MatchRow {
  semantic_rank?: number | null
  lexical_rank?: number | null
}

/** Reciprocal rank fusion of one chunk's positions (1-based; missing lists add nothing). */
export function rrfScore(ranks: ReadonlyArray<number | null | undefined>): number {
  let score = 0
  for (const r of ranks) if (typeof r === 'number' && Number.isFinite(r) && r >= 1) score += 1 / (RRF_K + r)
  return score
}

/**
 * The hybrid rows that remain after `keep`, re-ranked and fused again (dropping a row moves the rows
 * behind it up in its list), best first, at most k. Ties: the better single position, then semantic,
 * then id, as the SQL function orders them.
 */
export function fuseHybrid(rows: readonly HybridRow[], k: number, keep: (row: HybridRow) => boolean = () => true): HybridRow[] {
  const kept = rows.filter(keep)
  const positions = (key: 'semantic_rank' | 'lexical_rank') => {
    const listed = kept.filter((r) => typeof r[key] === 'number').sort((a, b) => (a[key] as number) - (b[key] as number) || cmp(a.id, b.id))
    return new Map(listed.map((r, i) => [r.id, i + 1]))
  }
  const sem = positions('semantic_rank')
  const lex = positions('lexical_rank')
  const fused = kept.map((r) => {
    const s = sem.get(r.id) ?? null
    const l = lex.get(r.id) ?? null
    return { row: { ...r, semantic_rank: s, lexical_rank: l }, score: rrfScore([s, l]) }
  })
  fused.sort((a, b) => b.score - a.score
    || best(a.row) - best(b.row)
    || (a.row.semantic_rank ?? Infinity) - (b.row.semantic_rank ?? Infinity)
    || cmp(a.row.id, b.row.id))
  return fused.slice(0, Math.max(0, k)).map((f) => f.row)
}

const best = (r: HybridRow) => Math.min(r.semantic_rank ?? Infinity, r.lexical_rank ?? Infinity)
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export { retrievalOf }

/**
 * Search shared by both retrieval entry points. With embeddings: true hybrid search
 * (match_ai_knowledge_hybrid: the top HYBRID_CANDIDATES of the semantic and of the keyword search,
 * merged by reciprocal rank fusion), so a chunk found by both lists ranks first and keyword matches
 * are never crowded out by semantic ones. Without embeddings (no key, a failed query embedding, or
 * the hybrid search failing): keyword search only, as before. A workspace with no vectors of the
 * current model gets the keyword list through the hybrid search. Best-effort: any failure yields
 * fewer or no matches. Only error names are logged, never the query or chunk text.
 */
async function matchKnowledge(
  db: DataClient,
  accountId: string,
  config: EmbeddingSource,
  queryText: string,
  k: number,
  audience: KnowledgeAudience,
): Promise<RawMatches> {
  const empty: RawMatches = { matches: [], retrieval: null }
  const query = queryText.trim()
  if (!query || k <= 0) return empty

  // Skip everything when the account has no knowledge base — otherwise
  // every draft / auto-reply would pay for a query embedding + an RPC
  // just to get []. One cheap indexed COUNT (head, no rows) instead of a
  // paid embeddings call on the hot path.
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
    if (error || !count) return empty
  } catch {
    return empty
  }

  // A chunk that tries to instruct the model never grounds customer text.
  const usable = (row: MatchRow) =>
    audience !== 'customer' || detectInjectionMarkers(String(row.content ?? '')).length === 0

  let rows: MatchRow[] | null = null
  const runtime = await embeddingRuntimeFor(config)
  if (runtime) {
    const usage: EmbeddingUsage = { tokens: 0 }
    try {
      // The embeddings provider is a provider call: personal data in the
      // customer's text is masked first. The keyword query stays raw (it
      // never leaves the database).
      let queryEmbedding: number[] | undefined
      try {
        [queryEmbedding] = await embedTexts(runtime, [redactForProvider(query).text], usage)
      } finally {
        await meterEmbedding(accountId, runtime, usage)
      }
      if (queryEmbedding) {
        const { data, error } = await db.rpc('match_ai_knowledge_hybrid', {
          p_account_id: accountId,
          p_query: query,
          p_query_embedding: toVectorLiteral(queryEmbedding),
          p_match_count: HYBRID_CANDIDATES * 2,
          p_audience: audience,
          p_embedding_model: runtime.model,
        })
        if (error) throw error
        if (Array.isArray(data)) rows = fuseHybrid(data as HybridRow[], k, usable)
      }
    } catch (err) {
      console.warn('[ai knowledge] hybrid retrieval failed, falling back to keywords', { error: errorName(err) })
    }
  }

  // Keyword search only (no embeddings, or the hybrid search failed).
  if (rows === null) {
    rows = []
    try {
      const { data, error } = await db.rpc('match_ai_knowledge_fts_v2', {
        p_account_id: accountId,
        p_query: query,
        p_match_count: k,
        p_audience: audience,
      })
      if (!error && Array.isArray(data)) rows = (data as MatchRow[]).filter(usable).slice(0, k)
    } catch (err) {
      console.warn('[ai knowledge] lexical retrieval failed', { error: errorName(err) })
    }
  }

  const matches = rows.map((m) => ({
    id: m.id,
    content: m.content,
    ...(typeof m.distance === 'number' ? { distance: m.distance } : {}),
    ...(typeof m.rank === 'number' ? { rank: m.rank } : {}),
    document_id: m.document_id ?? null,
    source_id: m.source_id ?? null,
  }))
  if (!matches.length) return empty
  return { matches, retrieval: retrievalOf(matches) }
}

/**
 * Retrieve up to `k` knowledge excerpts relevant to `queryText`.
 *
 * Hybrid when embeddings are available (the semantic matches of the current
 * model and the keyword matches, merged by reciprocal rank fusion), keyword
 * matches only without them. Best-effort:
 * any failure (no KB, embedding error, RPC error) degrades to fewer or
 * zero results and never throws into the draft / auto-reply path.
 * `audience` defaults to 'customer', the narrower set.
 */
export async function retrieveKnowledge(
  db: DataClient,
  accountId: string,
  config: EmbeddingSource,
  queryText: string,
  k = 5,
  audience: KnowledgeAudience = 'customer',
): Promise<string[]> {
  const { matches } = await matchKnowledge(db, accountId, config, queryText, k, audience)
  return matches.map((m) => m.content)
}

/**
 * Same search as retrieveKnowledge, but keeps each chunk's match scores
 * (for assessConfidence), the document it came from (id, source, title and
 * source url, never more of the document) and one citation per chunk.
 * Best-effort: a failed document lookup leaves the title and url null.
 */
export async function retrieveKnowledgeScored(
  db: DataClient,
  accountId: string,
  config: EmbeddingSource,
  queryText: string,
  k = 5,
  audience: KnowledgeAudience = 'customer',
): Promise<ScoredKnowledge> {
  const { matches, retrieval } = await matchKnowledge(db, accountId, config, queryText, k, audience)
  if (!matches.length) return { chunks: [], retrieval: null, citations: [] }
  const docs = await documentsFor(db, accountId, matches.map((m) => m.document_id).filter((d): d is string => !!d))
  const chunks: ScoredKnowledgeChunk[] = matches.map((m) => {
    const doc = m.document_id ? docs.get(m.document_id) : undefined
    return {
      ...m,
      title: doc ? String(doc.title ?? '').slice(0, 200) : null,
      source_url: doc?.source_url ?? null,
    }
  })
  return { chunks, retrieval, citations: chunks.map(citationOf) }
}

/** The citation shown for one retrieved chunk. */
export function citationOf(chunk: ScoredKnowledgeChunk): KnowledgeCitation {
  return {
    chunk_id: chunk.id,
    document_id: chunk.document_id,
    source_id: chunk.source_id,
    title: chunk.title,
    source_url: chunk.source_url,
  }
}

interface DocumentRef {
  id: string
  title: string
  source_url: string | null
}

/** document id → its title and url, read through the document policy. Empty on any failure. */
async function documentsFor(db: DataClient, accountId: string, documentIds: string[]): Promise<Map<string, DocumentRef>> {
  const out = new Map<string, DocumentRef>()
  const ids = [...new Set(documentIds)]
  if (!ids.length) return out
  try {
    const { data: docs, error } = await db.from('ai_knowledge_documents')
      .select('id, title, source_url').eq('account_id', accountId).in('id', ids)
    if (error || !Array.isArray(docs)) return out
    for (const doc of docs as DocumentRef[]) out.set(doc.id, doc)
  } catch {
    // best-effort: no document fields
  }
  return out
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown'
}
