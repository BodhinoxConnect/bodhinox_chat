import { AiError } from './types'
import { aiRequestTimeoutMs } from './defaults'
import { providerHttpError, toNetworkError } from './providers/shared'
import { getT } from '@/lib/i18n/translate'
import { assertProviderCallAllowed } from './gate'
import { testTransport } from './providers/fake'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'

const t = getT('LibErrors')

// ============================================================
// Embeddings (OpenAI-compatible).
//
// Used for the knowledge base's semantic-search path: embed each chunk at
// ingest, and embed the query at retrieval. The target is the platform's
// embedding settings (src/lib/ai/embedding-runtime.ts): OpenAI or an
// OpenAI-compatible endpoint, and a model that returns 1536 numbers (the
// `vector(1536)` column). A bare string is a workspace's own OpenAI key with
// text-embedding-3-small (the transition fallback).
// ============================================================

const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings'

/** The model every vector stored before managed embeddings was made with (and a workspace key's model). */
export const EMBEDDING_MODEL = 'text-embedding-3-small'

/** Where and how to embed. Server only: holds plain keys. */
export interface EmbeddingTarget {
  apiKey: string
  /** A replaced platform key still inside its rotation window: tried once when the current key is refused. */
  previousApiKey?: string | null
  model: string
  /** An OpenAI-compatible endpoint; null for OpenAI itself. */
  baseUrl?: string | null
}

/** The embeddings URL for an endpoint (its /chat/completions swapped for /embeddings), or OpenAI's. */
export function embeddingsUrl(baseUrl: string | null | undefined): string {
  if (!baseUrl) return OPENAI_EMBEDDINGS_URL
  return normalizeOpenAiCompatibleBaseUrl(baseUrl).replace(/\/chat\/completions$/, '/embeddings')
}

const privateHosts = () => new Set((process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS ?? '').split(',')
  .map((h) => h.trim().toLowerCase()).filter(Boolean))

// OpenAI accepts an array input; keep batches modest so a big re-index
// stays under request-size limits and partial failures are cheap.
const BATCH_SIZE = 96

interface EmbeddingResponse {
  data?: { embedding?: number[]; index?: number }[]
  usage?: { prompt_tokens?: number; total_tokens?: number }
}

/** Tokens the provider billed across an embedTexts call, filled batch by batch (so a later batch's failure still counts the earlier ones). */
export interface EmbeddingUsage {
  tokens: number
}

/** A batch's billed tokens: the provider's count, else characters / 4. */
export function batchTokens(data: EmbeddingResponse | null, batch: readonly string[]): number {
  const reported = Number(data?.usage?.total_tokens ?? data?.usage?.prompt_tokens)
  if (Number.isFinite(reported) && reported >= 0) return Math.round(reported)
  return batch.reduce((n, text) => n + Math.ceil(text.length / 4), 0)
}

/** Format a vector for a pgvector column / RPC param: `[0.1,0.2,...]`.
 *  PostgREST casts this text literal to `vector`; a raw JS array does
 *  not cast reliably. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

/**
 * Embed a list of strings, preserving input order. Batched; throws
 * `AiError` on provider/network failure so callers can decide whether
 * to degrade (retrieval) or surface (ingest). `usage`, when given, gets the
 * tokens of every batch the provider answered (for the embedding usage row).
 */
export async function embedTexts(
  target: string | EmbeddingTarget,
  inputs: string[],
  usage?: EmbeddingUsage,
): Promise<number[][]> {
  if (inputs.length === 0) return []
  // Deployment kill switch and dry-run guard, before any request.
  assertProviderCallAllowed()
  const fake = testTransport()
  if (fake) {
    const vectors = await fake.embed(inputs)
    if (usage) usage.tokens += batchTokens(null, inputs)
    return vectors
  }
  const { apiKey, previousApiKey = null, model, baseUrl = null } =
    typeof target === 'string' ? { apiKey: target, model: EMBEDDING_MODEL } : target
  const url = embeddingsUrl(baseUrl)
  // A custom endpoint is checked like a chat endpoint: no private or internal hosts unless allowed.
  if (baseUrl && !(await isDeliverableUrl(url, { allowPrivateHosts: privateHosts() }).catch(() => false))) {
    throw new AiError(t('ai.compatBlockedUrl', { envVar: 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS' }), { code: 'blocked_url', status: 400 })
  }
  const timeoutMs = aiRequestTimeoutMs()
  const out: number[][] = []
  let key = apiKey
  let fellBack = false

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE)

    let res: Response
    for (;;) {
      try {
        res = await fetch(url, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model, input: batch }),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (err) {
        throw toNetworkError(err)
      }
      // During a key rotation the replaced key may still be the one the provider knows.
      if ((res.status === 401 || res.status === 403) && previousApiKey && !fellBack) {
        fellBack = true
        key = previousApiKey
        continue
      }
      break
    }

    if (!res.ok) {
      throw await providerHttpError('Embeddings', res)
    }

    const data = (await res.json().catch(() => null)) as EmbeddingResponse | null
    // The provider billed this batch whether or not its body is usable.
    if (usage) usage.tokens += batchTokens(data, batch)
    const rows = data?.data
    if (!rows || rows.length !== batch.length) {
      throw new AiError(t('ai.embeddingsMalformed'), {
        code: 'embeddings_malformed',
      })
    }

    // Sort by index so order matches the input batch regardless of how
    // the provider returns them. Require a real numeric index — defaulting
    // a missing one to 0 would silently misalign chunks with their
    // vectors (chunk N gets chunk M's embedding), so fail loud instead.
    if (rows.some((r) => typeof r.index !== 'number')) {
      throw new AiError(t('ai.embeddingsMissingIndices'), {
        code: 'embeddings_malformed',
      })
    }
    const ordered = [...rows].sort((a, b) => a.index! - b.index!)
    for (const r of ordered) {
      if (!Array.isArray(r.embedding)) {
        throw new AiError(t('ai.embeddingsMissingVector'), {
          code: 'embeddings_malformed',
        })
      }
      out.push(r.embedding)
    }
  }

  return out
}
