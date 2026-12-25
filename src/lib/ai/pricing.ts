// What an AI call cost (managed AI, cost accounting). Prices live in platform_ai_model_prices
// (20270107000000_ai_usage_cost) in integer micro-USD per million tokens, each from its
// effective_from on; the price in effect at the time of a call is stored with the call's
// ai_usage_log row (cost_micro_usd plus the input/output price snapshot) and never recomputed.
// A model with no price stores NULL cost: never a guess. Money is platform-only: the app role cannot
// read the table or the cost columns, and no workspace API returns them.
//
//   costMicroUsd(usage, price)            integer maths, null without a price
//   priceInEffect(rows, provider, ...)    the row that applies at a time, or null
//   insertUsageRow(tx, accountId, row)    the ai_usage_log insert shared by settleAi and embeddings
//   recordEmbeddingUsage(accountId, ...)  one embedding row (mode 'embedding'); never throws

import type { PrismaClient } from '@prisma/client'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { logAiEvent } from './log'
import type { AiKeySource, AiUsageMode } from './types'

export type AiPriceKind = 'chat' | 'embedding'
/** Whose key paid the provider: a Bodhinox key, or the workspace's own. */
export type { AiKeySource }

export interface ModelPrice {
  provider: string
  model: string
  kind: AiPriceKind
  /** Micro-USD per million input (prompt) tokens. */
  input: number
  /** Micro-USD per million output (completion) tokens. */
  output: number
  effectiveFrom: Date
}

const MILLION = BigInt(1_000_000)

/**
 * Cost of one call in micro-USD, rounded half up, in integer maths (BigInt, so large token counts
 * at high prices cannot lose precision). Null when there is no price.
 */
export function costMicroUsd(usage: { promptTokens: number; completionTokens: number },
  price: Pick<ModelPrice, 'input' | 'output'> | null): number | null {
  if (!price) return null
  const whole = (n: number) => BigInt(Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0)
  const total = whole(usage.promptTokens) * whole(price.input) + whole(usage.completionTokens) * whole(price.output)
  return Number((total + MILLION / BigInt(2)) / MILLION)
}

/**
 * The provider name prices are kept under. OpenRouter calls are logged as openai_compatible with an
 * OpenRouter model id (vendor/model), so they are priced under 'openrouter'.
 */
export function pricingProvider(provider: string, model: string): string {
  return provider === 'openai_compatible' && model.includes('/') ? 'openrouter' : provider
}

/** The price row in effect at `at` for this provider, model and kind: the latest effective_from <= at. */
export function priceInEffect(rows: readonly ModelPrice[], provider: string, model: string, kind: AiPriceKind,
  at: Date = new Date()): ModelPrice | null {
  const p = pricingProvider(provider, model)
  const m = model.trim().toLowerCase()
  let best: ModelPrice | null = null
  for (const row of rows) {
    if (row.provider !== p || row.model !== m || row.kind !== kind || row.effectiveFrom > at) continue
    if (!best || row.effectiveFrom > best.effectiveFrom) best = row
  }
  return best
}

// The table is small and changes rarely: every process reads it at most once a minute.
const PRICE_TTL_MS = 60_000
let cache: { rows: ModelPrice[]; at: number } | null = null

/** Forget the cached prices (tests, and after a price change in this process). */
export function clearPriceCache(): void {
  cache = null
}

/** The price in effect now for every model, cached for a minute (never the history, which grows daily). On a read failure the last rows (or none) are used. */
async function loadPrices(accountId: string, db: PrismaClient): Promise<ModelPrice[]> {
  if (cache && Date.now() - cache.at < PRICE_TTL_MS) return cache.rows
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{
      provider: string; model: string; kind: AiPriceKind; input: bigint; output: bigint; effective_from: Date
    }[]>`SELECT DISTINCT ON (provider, model, kind) provider, model, kind, input_micro_usd_per_mtok AS input, output_micro_usd_per_mtok AS output, effective_from
      FROM platform_ai_model_prices WHERE effective_from <= now() ORDER BY provider, model, kind, effective_from DESC`, db)
    cache = {
      at: Date.now(),
      rows: (rows ?? []).map((r) => ({ provider: r.provider, model: r.model, kind: r.kind, input: Number(r.input),
        output: Number(r.output), effectiveFrom: new Date(r.effective_from) })),
    }
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'price_load_failed', accountId, error })
    cache = { at: Date.now(), rows: cache?.rows ?? [] }
  }
  return cache.rows
}

/** The price in effect now for a call, or null (no price, or the table could not be read). */
export async function currentPrice(accountId: string, provider: string, model: string, kind: AiPriceKind,
  db: PrismaClient = getWorkerPrisma()): Promise<ModelPrice | null> {
  // The database already kept only rows in effect by its own clock; this process's clock may run behind it.
  return priceInEffect(await loadPrices(accountId, db), provider, model, kind, new Date(8.64e15))
}

export interface UsageRow {
  conversationId: string | null
  mode: AiUsageMode
  provider: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  keySource: AiKeySource
  price: ModelPrice | null
  /** The metered source event and the row's position in it; a second insert for the same pair is skipped. */
  sourceKey: string | null
  seq: number
}

const nonNegative = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0)

/**
 * Inserts one ai_usage_log row with its cost. With a source key the row is written once per
 * (event, position): a replay finds it and writes nothing. Inside withTenant on the worker.
 */
export async function insertUsageRow(tx: TenantTransaction, accountId: string, row: UsageRow): Promise<void> {
  const prompt = nonNegative(row.promptTokens)
  const completion = nonNegative(row.completionTokens)
  const cost = costMicroUsd({ promptTokens: prompt, completionTokens: completion }, row.price)
  const seq = row.sourceKey === null ? null : Math.min(999, Math.max(0, Math.trunc(row.seq)))
  await tx.$executeRaw`
    INSERT INTO ai_usage_log(account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens,
      key_source, cost_micro_usd, input_price, output_price, source_key, log_seq)
    SELECT ${accountId}::uuid,
      (SELECT c.id FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${row.conversationId}::uuid),
      ${row.mode}, ${row.provider}, ${row.model.slice(0, 200)}, ${prompt}, ${completion}, ${nonNegative(row.totalTokens)},
      ${row.keySource}, ${cost}::bigint, ${row.price?.input ?? null}::bigint, ${row.price?.output ?? null}::bigint,
      ${row.sourceKey}, ${seq}::smallint
    WHERE ${row.sourceKey}::text IS NULL OR NOT EXISTS (
      SELECT 1 FROM ai_usage_log u WHERE u.account_id=${accountId}::uuid AND u.source_key=${row.sourceKey} AND u.log_seq=${seq}::smallint)`
}

/**
 * One knowledge-indexing or knowledge-search embedding call: a usage row (mode 'embedding') with
 * its cost. Not charged in AI credits and not counted in the workspace's AI tokens (no ledger
 * entry). Nothing is written for zero tokens. Never throws: indexing and replies must not fail on
 * accounting.
 */
export async function recordEmbeddingUsage(accountId: string,
  input: { tokens: number; model: string; keySource: AiKeySource; provider?: string },
  db?: PrismaClient): Promise<void> {
  const tokens = nonNegative(input.tokens)
  if (tokens === 0) return
  try {
    const client = db ?? getWorkerPrisma()
    const provider = input.provider ?? 'openai'
    const price = await currentPrice(accountId, provider, input.model, 'embedding', client)
    await withTenant({ accountId, role: 'owner' }, (tx) => insertUsageRow(tx, accountId, {
      conversationId: null, mode: 'embedding', provider, model: input.model, promptTokens: tokens, completionTokens: 0,
      totalTokens: tokens, keySource: input.keySource, price, sourceKey: null, seq: 0,
    }), client)
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'log_insert_failed', accountId, error })
  }
}
