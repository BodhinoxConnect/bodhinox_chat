// The daily OpenRouter price refresh (fix-l) without a database: when it is queued, what it sends to the database
// and what it logs. The 50% rule itself is the database's (price-refresh.integration.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import hi from '../../../messages/hi.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'
import type { OpenRouterModel } from './openrouter'

const h = vi.hoisted(() => ({ statements: [] as { sql: string; values: unknown[] }[] }))
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({ $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => { h.statements.push({ sql: s.join('?'), values }); return 1 } }),
}))

import { isLargeMove, microPerMtok, resetAiPriceRefreshScheduleForTests, runAiPriceRefresh, scheduleAiPriceRefresh } from './price-refresh'

const NOW = Date.parse('2026-12-22T23:30:00Z')
const model = (id: string, inputPerMillion: number, outputPerMillion: number): OpenRouterModel =>
  ({ id, name: id, inputPerMillion, outputPerMillion, contextLength: null, free: false }) as OpenRouterModel

/** A database with these priced models; `answer` is what platform_ai_price_refresh returns (or throws) per model. */
function fakeDb(priced: string[], answer: (model: string) => string = () => 'unchanged') {
  const calls: unknown[][] = []
  const $queryRaw = vi.fn(async (s: TemplateStringsArray, ...values: unknown[]) => {
    if (s.join('?').includes('platform_ai_price_refresh')) {
      calls.push(values)
      return [{ result: answer(values[0] as string) }]
    }
    return priced.map((m) => ({ model: m }))
  })
  return { calls, db: { $queryRaw } as never }
}
let logs: unknown[][]

beforeEach(() => {
  h.statements = []
  logs = []
  resetAiPriceRefreshScheduleForTests()
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args) })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('price rules', () => {
  it.each([[100_000, 150_000, false], [100_000, 150_001, true], [100_000, 50_000, false], [100_000, 49_999, true], [0, 0, false],
    [0, 1, true], [100_000, 0, true], [1, 2, true], [3, 4, false]])('%i -> %i is large: %s', (from, to, large) => {
    expect(isLargeMove(from, to)).toBe(large)
  })

  it('turns dollars per million into whole micro-USD, and refuses what cannot be stored', () => {
    expect([0.1, 0, 3].map(microPerMtok)).toEqual([100_000, 0, 3_000_000])
    expect([Number.NaN, Number.POSITIVE_INFINITY, -1, 1e7].map(microPerMtok)).toEqual([null, null, null, null])
  })
})

describe('scheduleAiPriceRefresh', () => {
  it('queues one tenantless job per UTC day and looks again after an hour', async () => {
    expect(await scheduleAiPriceRefresh(NOW)).toBe(1)
    expect(h.statements[0].sql).toContain('INSERT INTO jobs(type,payload,dedupe_key,max_attempts)')
    expect(h.statements[0].sql).toContain(',2) ON CONFLICT(dedupe_key) DO NOTHING')
    expect(h.statements[0].values).toEqual(['ai.price_refresh', 'ai-price-refresh:2026-12-22'])
    expect(await scheduleAiPriceRefresh(NOW + 59 * 60_000)).toBe(0)
    expect(h.statements).toHaveLength(1)
    await scheduleAiPriceRefresh(NOW + 60 * 60_000)
    expect(h.statements[1].values[1]).toBe('ai-price-refresh:2026-12-23')
  })

  it('does nothing while AI is off', async () => {
    vi.stubEnv('AI_ENABLED', 'false')
    expect(await scheduleAiPriceRefresh(NOW, true)).toBe(0)
    expect(h.statements).toEqual([])
    const fetch = vi.fn()
    const { db } = fakeDb(['a/one'])
    expect(await runAiPriceRefresh(undefined, { fetch, db })).toMatchObject({ checked: 0, available: false })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('runAiPriceRefresh', () => {
  it('writes nothing and does not fail when the catalogue is unavailable', async () => {
    const { db, calls } = fakeDb(['a/one'])
    await expect(runAiPriceRefresh(undefined, { fetch: async () => null, db })).resolves
      .toEqual({ checked: 0, applied: 0, held: 0, unchanged: 0, dismissed: 0, skipped: 0, available: false })
    expect(calls).toEqual([])
  })

  it('sends only priced models the catalogue has, by lower-cased id, never the free router', async () => {
    const { db, calls } = fakeDb(['a/one', 'gone/model', 'openrouter/free', 'x/bad'], () => 'applied')
    const result = await runAiPriceRefresh(undefined, { db, fetch: async () => [
      model('openrouter/free', 0, 0), model('A/One', 0.1, 0.5), model('not/priced', 1, 1), model('x/bad', Number.NaN, 1)] })
    expect(calls).toEqual([['a/one', 100_000, 500_000]])
    expect(result).toEqual({ checked: 4, applied: 1, held: 0, unchanged: 0, dismissed: 0, skipped: 3, available: true })
  })

  it('checks the lease before every call and stops when it is lost', async () => {
    const { db, calls } = fakeDb(['a/one', 'a/two', 'a/three'])
    let left = 2
    const lease = vi.fn(() => { if (left-- === 0) throw new Error('lease lost') })
    await expect(runAiPriceRefresh(lease, { db, fetch: async () => ['a/one', 'a/two', 'a/three'].map((id) => model(id, 1, 1)) })).rejects.toThrow('lease lost')
    expect(calls.map((c) => c[0])).toEqual(['a/one', 'a/two'])
  })

  it("carries on after one model's database error, and logs counts and codes only", async () => {
    const { db, calls } = fakeDb(['a/one', 'a/two', 'a/three', 'a/four'], (m) => {
      if (m === 'a/one') throw Object.assign(new Error('secret detail about a/one at 123456'), { code: '57014' })
      return m === 'a/two' ? 'held' : m === 'a/three' ? 'recent' : 'applied'
    })
    const result = await runAiPriceRefresh(undefined, { db, fetch: async () => ['a/one', 'a/two', 'a/three', 'a/four'].map((id) => model(id, 0.123456, 1)) })
    expect(calls).toHaveLength(4)
    expect(result).toEqual({ checked: 4, applied: 1, held: 1, unchanged: 0, dismissed: 0, skipped: 2, available: true })
    const text = JSON.stringify(logs)
    expect(text).toContain('57014')
    expect(text).toContain('"held":1')
    expect(text).not.toMatch(/a\/(one|two|three|four)|123456|secret/)
    expect(text).toContain('waiting for approval')
  })

  it('counts a change an admin already dismissed apart, with no "waiting for approval" warning', async () => {
    const { db } = fakeDb(['a/one'], () => 'dismissed')
    expect(await runAiPriceRefresh(undefined, { db, fetch: async () => [model('a/one', 1, 1)] }))
      .toEqual({ checked: 1, applied: 0, held: 0, unchanged: 0, dismissed: 1, skipped: 0, available: true })
    expect(JSON.stringify(logs)).not.toContain('waiting for approval')
  })
})

it('the AI setup texts name no server variable in any complete language', () => {
  for (const m of [en, es, ko, pt, hi]) {
    const { description, geminiSecurityNotice, geminiEnvHint } = m.Settings.aiConfig
    for (const text of [description, geminiSecurityNotice, geminiEnvHint]) expect(text).not.toMatch(/GEMINI_API_KEY|[A-Z]+_[A-Z_]+/)
  }
})
