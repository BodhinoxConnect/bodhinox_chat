// Daily OpenRouter price refresh (fix-l; migration 20270310400000_platform_ai_price_holds).
//
// Once per UTC day the worker reads OpenRouter's public catalogue and offers its price for every OpenRouter chat
// model that already has one in platform_ai_model_prices. The database decides (platform_ai_price_refresh): a
// small move becomes a new price row from now on; a move of more than half, from the price in effect or from the last
// one a person set or approved, is held for a super admin on Platform > AI prices. Costs already stored on past calls never change. Nothing is written when the catalogue
// cannot be read, and models without a price stay on the console's "Price missing" list. Logs hold counts only.

import { getWorkerPrisma } from '@/lib/db/prisma'
import { aiDeploymentEnabled } from './gate'
import { OPENROUTER_FREE_MODEL } from './openrouter'
import { fetchOpenRouterCatalogueFresh } from './openrouter-catalogue'

export const AI_PRICE_REFRESH_JOB = 'ai.price_refresh'
const SCHEDULE_INTERVAL_MS = 60 * 60_000
const MAX_MICRO = 1_000_000_000_000

/** Dollars per million tokens -> whole micro-USD per million tokens; null when it is not a storable price. */
export function microPerMtok(perMillionUsd: number): number | null {
  const micro = Math.round(perMillionUsd * 1e6)
  return Number.isSafeInteger(micro) && micro >= 0 && micro <= MAX_MICRO ? micro : null
}

/** The database's rule for one price component, for tests and readers: more than half of the old price, either way. */
export const isLargeMove = (oldMicro: number, newMicro: number): boolean => Math.abs(newMicro - oldMicro) * 2 > oldMicro

let lastSchedule = Number.NEGATIVE_INFINITY

/** Queues at most one refresh per UTC day (looked at once an hour); nothing while AI is off. Returns how many were queued. */
export async function scheduleAiPriceRefresh(now: number = Date.now(), force = false): Promise<number> {
  if (!aiDeploymentEnabled()) return 0
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0
  lastSchedule = now
  const day = new Date(now).toISOString().slice(0, 10)
  return getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,payload,dedupe_key,max_attempts)
    VALUES(${AI_PRICE_REFRESH_JOB},'{}'::jsonb,${`ai-price-refresh:${day}`},2) ON CONFLICT(dedupe_key) DO NOTHING`
}

/** Test hook. */
export function resetAiPriceRefreshScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY
}

export interface AiPriceRefreshResult {
  /** Priced models looked at. */
  checked: number
  applied: number
  held: number
  unchanged: number
  /** Large moves an admin already refused with exactly these numbers: nothing is waiting. */
  dismissed: number
  /** Not in the catalogue, no usable price, changed less than 20 hours ago, or a failed call. */
  skipped: number
  /** False when the catalogue could not be read (nothing was written). */
  available: boolean
}

type Deps = { fetch: typeof fetchOpenRouterCatalogueFresh; db: Pick<ReturnType<typeof getWorkerPrisma>, '$queryRaw'> }

/** One refresh. Safe to run again: an applied price is then 'unchanged', a held one stays one open hold. */
export async function runAiPriceRefresh(assertLease: () => void = () => {}, deps?: Deps): Promise<AiPriceRefreshResult> {
  const counts: AiPriceRefreshResult = { checked: 0, applied: 0, held: 0, unchanged: 0, dismissed: 0, skipped: 0, available: false }
  if (!aiDeploymentEnabled()) return counts
  const { fetch, db } = deps ?? { fetch: fetchOpenRouterCatalogueFresh, db: getWorkerPrisma() }
  const models = await fetch()
  if (!models) {
    // Not a failed job: tomorrow's asks again, and the prices in effect stay.
    console.warn('[ai-prices] catalogue unavailable')
    return counts
  }
  counts.available = true
  const catalogue = new Map(models.filter((m) => m.id !== OPENROUTER_FREE_MODEL).map((m) => [m.id.toLowerCase(), m]))
  const priced = await db.$queryRaw<{ model: string }[]>`
    SELECT DISTINCT model FROM platform_ai_model_prices
    WHERE provider='openrouter' AND kind='chat' AND effective_from <= now() ORDER BY model LIMIT 500`
  for (const { model } of priced) {
    counts.checked++
    const offer = catalogue.get(model)
    const input = offer ? microPerMtok(offer.inputPerMillion) : null
    const output = offer ? microPerMtok(offer.outputPerMillion) : null
    if (input === null || output === null) { counts.skipped++; continue }
    assertLease()
    try {
      // Also for an equal price: the database then closes a hold that is no longer needed.
      const [row] = await db.$queryRaw<{ result: string }[]>`
        SELECT platform_ai_price_refresh(${model}::text, ${input}::bigint, ${output}::bigint) AS result`
      if (row.result === 'applied' || row.result === 'held' || row.result === 'unchanged' || row.result === 'dismissed') counts[row.result]++
      else counts.skipped++
    } catch (error) {
      counts.skipped++
      console.error('[ai-prices] refresh of one model failed', { code: (error as { code?: string } | null)?.code ?? 'unknown' })
    }
  }
  console.info('[ai-prices] refresh', counts)
  if (counts.held > 0) console.warn('[ai-prices] price changes waiting for approval', { held: counts.held })
  return counts
}
