// OpenRouter's public model catalogue, fetched without any key and cached in
// this server process for an hour. The response is untrusted: it is size-capped
// and every row is validated by parseOpenRouterCatalogue. A failed refresh keeps
// serving the last good copy; with none, only the automatic free router is offered.

import { OPENROUTER_BASE_URL, OPENROUTER_FREE_MODEL, parseOpenRouterCatalogue, type OpenRouterModel } from './openrouter'

export const CATALOGUE_TTL_MS = 60 * 60 * 1000
/** After a failed fetch with nothing cached, wait this long before asking again. */
const RETRY_AFTER_FAILURE_MS = 60 * 1000
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

type Cached = { models: OpenRouterModel[]; fetchedAt: number }
let cached: Cached | null = null
let failedAt = 0
let inFlight: Promise<Cached | null> | null = null

async function fetchCatalogue(): Promise<Cached | null> {
  try {
    const response = await fetch(`${OPENROUTER_BASE_URL}/models`, { signal: AbortSignal.timeout(10_000), redirect: 'error', cache: 'no-store' })
    if (!response.ok) return null
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) return null
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) return null
    return { models: parseOpenRouterCatalogue(JSON.parse(text)), fetchedAt: Date.now() }
  } catch {
    return null
  }
}

/** The catalogue: fresh from cache, else one shared fetch. available is false when no real copy could be had. */
export async function getOpenRouterCatalogue(): Promise<{ models: OpenRouterModel[]; available: boolean }> {
  const now = Date.now()
  if (cached && now - cached.fetchedAt < CATALOGUE_TTL_MS) return { models: cached.models, available: true }
  if (!cached && now - failedAt < RETRY_AFTER_FAILURE_MS) return { models: parseOpenRouterCatalogue(null), available: false }
  inFlight ??= fetchCatalogue().finally(() => { inFlight = null })
  const fresh = await inFlight
  if (fresh) { cached = fresh; return { models: fresh.models, available: true } }
  if (cached) {
    // Serve the last good copy and try again in a minute, not on every request.
    cached = { ...cached, fetchedAt: now - CATALOGUE_TTL_MS + RETRY_AFTER_FAILURE_MS }
    return { models: cached.models, available: true }
  }
  failedAt = now
  return { models: parseOpenRouterCatalogue(null), available: false }
}

/**
 * The catalogue as it is right now: no cache read, no cache write, never a stale copy. null when it could not be
 * read, or when the answer holds no model (an error object, or a new response shape): the parser then returns only
 * the free router. For the daily price refresh, which must not act on old prices or report such an answer as healthy.
 */
export async function fetchOpenRouterCatalogueFresh(): Promise<OpenRouterModel[] | null> {
  const models = (await fetchCatalogue())?.models
  return models?.some((m) => m.id !== OPENROUTER_FREE_MODEL) ? models : null
}

/** Test hook: forget the cached catalogue. */
export function __resetOpenRouterCatalogueForTests(): void {
  cached = null
  failedAt = 0
  inFlight = null
}
