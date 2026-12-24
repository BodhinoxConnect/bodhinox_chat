// The workspace's AI usage this billing month (GET /api/ai/usage and its CSV), aggregated in SQL
// so a busy workspace is summarised in full: one row per day, mode, provider and model (at most
// 31 days x a few modes x a few models), never one per AI call. Credits and tokens only: the
// money columns of ai_usage_log are not readable by the app role and are never selected here.
// Runs inside withTenant; ai_usage_log RLS limits it to admins of the workspace.

import type { TenantTransaction } from '@/lib/db/tenant'
import { getEntitlements } from '@/lib/billing/entitlements'
import { aiCreditLimitQuarters, aiCreditState } from '@/lib/billing/limits'
import { BILLING_TIME_ZONE } from '@/lib/billing/usage'
import { quartersToCredits } from './credits'
import { creditRunway, readBudgetView } from './budget-view'

export interface UsageGroup {
  /** Calendar day, YYYY-MM-DD, in the billing time zone. */
  day: string
  mode: string
  provider: string
  model: string
  calls: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

/** What the workspace sees a call as: a reply to a customer, a helper for staff, or knowledge indexing and search. */
export type UsageFeature = 'replies' | 'helpers' | 'knowledge'

/** By usage mode: auto_reply is replies (also flow replies), embedding is knowledge, the rest helpers. */
export function featureOf(mode: string): UsageFeature {
  if (mode === 'embedding') return 'knowledge'
  if (mode === 'auto_reply') return 'replies'
  return 'helpers'
}

/** Which key the workspace's AI runs on: Bodhinox's (included), its own, or none set up. */
export type UsageKey = 'platform' | 'workspace' | 'none'

export interface UsageSummary {
  period: { start: string; resets_at: string }
  key: UsageKey
  /** AI credits in whole credits (one decimal). plan/limit null: unlimited. runs_out_at: see creditRunway. */
  credits: { used: number; plan: number | null; packs: number; limit: number | null; runs_out_at: string | null }
  /** AI tokens (knowledge embeddings excluded). cap: the workspace's own cap; limit: the lower of cap and plan. */
  tokens: { used: number; cap: number | null; plan_limit: number | null; limit: number | null; runs_out_at: string | null }
  by_feature: Record<UsageFeature, { calls: number; tokens: number }>
  daily: { date: string; tokens: number; knowledge_tokens: number; calls: number }[]
  by_model: { provider: string; model: string; calls: number; tokens: number }[]
}

const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/

/** Usage since `since`, grouped by calendar day (in `timeZone`), mode, provider and model. */
export async function aiUsageGroups(tx: TenantTransaction, accountId: string, since: Date, timeZone: string): Promise<UsageGroup[]> {
  const zone = TIME_ZONE.test(timeZone) ? timeZone : 'UTC'
  const rows = await tx.$queryRaw<UsageGroup[]>`
    SELECT to_char(created_at AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS day, mode, provider, model,
      count(*)::int AS calls,
      COALESCE(sum(prompt_tokens), 0)::float8 AS prompt_tokens,
      COALESCE(sum(completion_tokens), 0)::float8 AS completion_tokens,
      COALESCE(sum(total_tokens), 0)::float8 AS total_tokens
    FROM ai_usage_log
    WHERE account_id = ${accountId}::uuid AND created_at >= ${since}
    GROUP BY 1, 2, 3, 4
    ORDER BY 1, 2, 3, 4`
  return rows.map((r) => ({
    day: r.day, mode: r.mode, provider: r.provider, model: r.model,
    calls: Number(r.calls), prompt_tokens: Number(r.prompt_tokens),
    completion_tokens: Number(r.completion_tokens), total_tokens: Number(r.total_tokens),
  }))
}

/** The billing month's start (India time). */
export async function billingMonthStart(tx: TenantTransaction): Promise<Date> {
  const [period] = await tx.$queryRaw<{ start: Date }[]>`
    SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE} AS start`
  return new Date(period.start)
}

/** Usage since the billing month began, grouped by billing-zone day, mode, provider and model. */
export async function aiUsageMonthGroups(tx: TenantTransaction, accountId: string): Promise<UsageGroup[]> {
  return aiUsageGroups(tx, accountId, await billingMonthStart(tx), BILLING_TIME_ZONE)
}

/** The key the workspace's chat runs on now: Bodhinox AI or Gemini's server key ('platform'), or its own. */
async function currentKey(tx: TenantTransaction, accountId: string): Promise<UsageKey> {
  const [row] = await tx.$queryRaw<{ provider: string; key_mode: string }[]>`SELECT provider, key_mode FROM ai_configs WHERE account_id=${accountId}::uuid`
  if (!row) return 'none'
  return row.key_mode === 'managed' || row.provider === 'gemini' ? 'platform' : 'workspace'
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: BILLING_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })

/** Every day of the billing month so far, YYYY-MM-DD in the billing time zone, oldest first. */
export function monthDayKeys(start: Date, now: Date = new Date()): string[] {
  const keys: string[] = []
  const last = dayFormat.format(now)
  // Noon steps never land on a day boundary (India has no daylight saving).
  for (let t = start.getTime() + 12 * 3_600_000; keys.length < 32; t += 86_400_000) {
    const key = dayFormat.format(new Date(t))
    keys.push(key)
    if (key >= last) break
  }
  return keys
}

/** Pure: the groups folded into the summary's breakdowns. */
export function foldUsage(groups: readonly UsageGroup[], dayKeys: readonly string[]): Pick<UsageSummary, 'by_feature' | 'daily' | 'by_model'> {
  const byFeature: UsageSummary['by_feature'] = { replies: { calls: 0, tokens: 0 }, helpers: { calls: 0, tokens: 0 }, knowledge: { calls: 0, tokens: 0 } }
  const daily = new Map(dayKeys.map((date) => [date, { date, tokens: 0, knowledge_tokens: 0, calls: 0 }]))
  const models = new Map<string, UsageSummary['by_model'][number]>()
  for (const g of groups) {
    const feature = featureOf(g.mode)
    byFeature[feature].calls += g.calls
    byFeature[feature].tokens += g.total_tokens
    const day = daily.get(g.day)
    if (day) {
      if (feature === 'knowledge') day.knowledge_tokens += g.total_tokens
      else day.tokens += g.total_tokens
      day.calls += g.calls
    }
    const key = `${g.provider}:${g.model}`
    const m = models.get(key) ?? { provider: g.provider, model: g.model, calls: 0, tokens: 0 }
    m.calls += g.calls
    m.tokens += g.total_tokens
    models.set(key, m)
  }
  return { by_feature: byFeature, daily: [...daily.values()], by_model: [...models.values()].sort((a, b) => b.tokens - a.tokens) }
}

/** The month's summary for the Usage view. Inside withTenant as an admin. */
export async function readUsageSummary(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<UsageSummary> {
  const budget = await readBudgetView(tx, accountId, now)
  const planCredits = (await getEntitlements(tx, accountId)).limits.ai_messages
  const state = await aiCreditState(tx, accountId)
  const start = await billingMonthStart(tx)
  const groups = await aiUsageGroups(tx, accountId, start, BILLING_TIME_ZONE)
  const used = quartersToCredits(state.usedQuarters)
  const limit = planCredits === null ? null : quartersToCredits(aiCreditLimitQuarters(planCredits, state))
  return {
    period: { start: start.toISOString(), resets_at: budget.resets_at },
    key: await currentKey(tx, accountId),
    credits: {
      used,
      plan: planCredits,
      packs: quartersToCredits(state.packQuarters),
      limit,
      runs_out_at: creditRunway({ used, limit, firstUsedAt: budget.first_used_at, resetsAt: budget.resets_at, now }),
    },
    tokens: { used: budget.used, cap: budget.cap, plan_limit: budget.plan_limit, limit: budget.limit, runs_out_at: budget.runs_out_at },
    ...foldUsage(groups, monthDayKeys(start, now)),
  }
}

const CSV_HEADER = ['date', 'feature', 'mode', 'provider', 'model', 'calls', 'prompt_tokens', 'completion_tokens', 'total_tokens']

/** A cell a spreadsheet will not run as a formula, quoted when needed. */
function cell(value: string | number): string {
  let text = String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** The month's rows as CSV: tokens and calls only, never money. */
export function usageCsv(groups: readonly UsageGroup[]): string {
  const lines = [CSV_HEADER.join(',')]
  for (const g of groups) {
    lines.push([g.day, featureOf(g.mode), g.mode, g.provider, g.model, g.calls, g.prompt_tokens, g.completion_tokens, g.total_tokens].map(cell).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}
