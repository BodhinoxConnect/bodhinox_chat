/** Public preset metadata. API keys always use encrypted account settings. Client-safe: no server imports. */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
export const OPENROUTER_FREE_MODEL = 'openrouter/free'

/** One text-in, text-out model of OpenRouter's public catalogue. Prices are USD per million tokens. */
export type OpenRouterModel = {
  id: string
  name: string
  inputPerMillion: number
  outputPerMillion: number
  /** Largest context in tokens, or null when the catalogue does not say. */
  contextLength: number | null
  free: boolean
}

/** The catalogue is untrusted input: at most this many rows are read, ids and names at most this long. */
export const MAX_CATALOGUE_MODELS = 1000
export const MAX_MODEL_ID_CHARS = 200
export const MAX_MODEL_NAME_CHARS = 120
/** A per-token price above this ($10,000 per million) is treated as a bad row. */
const MAX_PRICE_PER_TOKEN = 0.01
const MAX_CONTEXT_TOKENS = 100_000_000
const MODEL_ID = /^~?[A-Za-z0-9][A-Za-z0-9._\-/:]*$/

const AUTO_FREE: OpenRouterModel = {
  id: OPENROUTER_FREE_MODEL, name: 'Automatic free model (OpenRouter)', inputPerMillion: 0, outputPerMillion: 0, contextLength: null, free: true,
}

export function isOpenRouterBaseUrl(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value.trim())
    return url.origin === 'https://openrouter.ai' && !url.username && !url.password && !url.search && !url.hash &&
      ['/api/v1', '/api/v1/chat/completions'].includes(url.pathname.replace(/\/+$/, ''))
  } catch { return false }
}

/** A catalogue price (USD per token, a string or number): finite, 0 or more and below the cap, else null. */
function pricePerToken(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  if (typeof value === 'string' && (value.length > 32 || !value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= MAX_PRICE_PER_TOKEN ? n : null
}

/** Per token to per million, rounded to a millionth of a dollar (no float noise). */
const perMillion = (perToken: number) => Math.round(perToken * 1e12) / 1e6

const cleanName = (value: unknown, fallback: string) => {
  if (typeof value !== 'string') return fallback
  // Control characters and bidi overrides out; whitespace collapsed; then capped.
  const clean = value.slice(0, 4 * MAX_MODEL_NAME_CHARS)
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim()
  return clean ? Array.from(clean).slice(0, MAX_MODEL_NAME_CHARS).join('') : fallback
}

const hasText = (list: unknown) => Array.isArray(list) && list.includes('text')

/** One catalogue row as a model, or null when any field is the wrong type or out of range. */
function parseRow(row: unknown): OpenRouterModel | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const id = r.id
  if (typeof id !== 'string' || id.length > MAX_MODEL_ID_CHARS || !MODEL_ID.test(id)) return null
  const architecture = r.architecture as Record<string, unknown> | null | undefined
  if (!architecture || typeof architecture !== 'object' || !hasText(architecture.input_modalities) || !hasText(architecture.output_modalities)) return null
  const pricing = r.pricing as Record<string, unknown> | null | undefined
  if (!pricing || typeof pricing !== 'object') return null
  const input = pricePerToken(pricing.prompt)
  const output = pricePerToken(pricing.completion)
  if (input === null || output === null) return null
  // A per-request fee is not shown by a per-token price, so such models are left out.
  if (pricing.request != null && pricePerToken(pricing.request) !== 0) return null
  const context = r.context_length
  const contextLength = typeof context === 'number' && Number.isInteger(context) && context > 0 && context <= MAX_CONTEXT_TOKENS ? context : null
  return {
    id, name: cleanName(r.name, id), inputPerMillion: perMillion(input), outputPerMillion: perMillion(output), contextLength,
    free: input === 0 && output === 0,
  }
}

/**
 * Every text-in, text-out model of OpenRouter's public catalogue, with prices:
 * the automatic free router first, the rest by name. Bad rows (wrong types,
 * negative or huge prices, bad ids, per-request fees) are dropped; at most
 * MAX_CATALOGUE_MODELS rows are read.
 */
export function parseOpenRouterCatalogue(value: unknown): OpenRouterModel[] {
  const rows = value && typeof value === 'object' && 'data' in value && Array.isArray(value.data) ? value.data.slice(0, MAX_CATALOGUE_MODELS) : []
  const models = new Map<string, OpenRouterModel>()
  for (const row of rows) {
    const model = parseRow(row)
    if (model && model.id !== OPENROUTER_FREE_MODEL && !models.has(model.id)) models.set(model.id, model)
  }
  return [AUTO_FREE, ...[...models.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))]
}

/** A price per million tokens in US dollars for display: "$0", "$0.15", "$3", "$0.0375". */
export function formatPricePerMillion(value: number): string {
  if (!(value > 0)) return '$0'
  const digits = value >= 1 ? 2 : value >= 0.01 ? 4 : 6
  return `$${Number(value.toFixed(digits))}`
}
