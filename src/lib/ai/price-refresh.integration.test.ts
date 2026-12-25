// Daily OpenRouter price refresh and the held price changes on real PostgreSQL (20270310400000_platform_ai_price_holds):
// the worker role applies small moves and can only hold large ones; history (price rows and stored call costs) is never
// rewritten; a super admin approves exactly the numbers shown or dismisses them, audited; and no other role reaches the
// table or the functions. Isolated test database only.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { listAiPriceHolds, listPlatformAiPrices, resolveAiPriceHold, setPlatformAiPrice, type AiPriceHoldInput } from '@/lib/platform/ai-usage'
import { closeFixture, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures'
import type { PlatformAdmin } from '@/types/platform'
import type { OpenRouterModel } from './openrouter'
import { isLargeMove, runAiPriceRefresh } from './price-refresh'
import { clearPriceCache, currentPrice } from './pricing'

const databases = fixtureDatabaseUrls()
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL
const pool = () => fixtureOwnerPool()
const tag = randomUUID().slice(0, 8)
const A = randomUUID(), ownerA = randomUUID()
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `price-hold-${tag}@bodhinox.test`, role: 'super_admin', owner: true,
  accountId: randomUUID() }
let n = 0
/** A new OpenRouter chat model with one price, set a month ago by hand unless said otherwise. */
async function priced(input: number, output: number, over: { source?: string; ago?: string } = {}): Promise<string> {
  const model = `test-${tag}/m${++n}`
  await pool().query(`INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source)
    VALUES ('openrouter', $1, 'chat', $2, $3, now() - $4::interval, $5)`, [model, input, output, over.ago ?? '30 days', over.source ?? 'manual'])
  return model
}
/** The job itself, on the worker role, with a catalogue holding only this model. */
const refresh = async (model: string, input: number, output: number) => {
  const result = await runAiPriceRefresh(undefined, { db: getWorkerPrisma(), fetch: async () => [
    { id: model.toUpperCase(), name: model, inputPerMillion: input / 1e6, outputPerMillion: output / 1e6, contextLength: null, free: false } as OpenRouterModel] })
  return (['applied', 'held', 'unchanged', 'dismissed'] as const).find((k) => result[k] === 1) ?? 'skipped'
}
const prices = async (model: string) => (await pool().query<{ input: number; output: number; source: string }>(
  `SELECT input_micro_usd_per_mtok::float8 AS input, output_micro_usd_per_mtok::float8 AS output, source FROM platform_ai_model_prices
   WHERE model = $1 ORDER BY effective_from`, [model])).rows
const holds = async (model: string) => (await pool().query<Record<string, unknown>>(
  `SELECT id, status, resolved_by, last_seen_at, current_input_micro_usd_per_mtok::float8 AS cur_in, current_output_micro_usd_per_mtok::float8 AS cur_out,
     proposed_input_micro_usd_per_mtok::float8 AS new_in, proposed_output_micro_usd_per_mtok::float8 AS new_out
   FROM platform_ai_price_holds WHERE model = $1 ORDER BY first_seen_at`, [model])).rows
const audits = async (model: string) => (await pool().query<{ admin_email: string; action: string; reason: string; detail: Record<string, unknown> }>(
  'SELECT admin_email, action, reason, detail FROM platform_audit_log WHERE target_ref = $1 ORDER BY created_at, id', [`openrouter:${model}:chat`])).rows
const inEffect = async (model: string) => {
  clearPriceCache()
  const p = await currentPrice(A, 'openai_compatible', model, 'chat')
  return p && [p.input, p.output]
}
const open = async (model: string) => (await listAiPriceHolds()).find((h) => h.model === model)
const answer = (id: string, action: AiPriceHoldInput['action'], input: number, output: number, reason = 'Checked on the OpenRouter site') =>
  resolveAiPriceHold(ops, { id, action, input, output, reason })

describe.skipIf(!databases || !platformUrl)('OpenRouter price refresh on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const level of ['info', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await pool().query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES ($1, $2, 'Price test', 'test-only-hash')", [ownerA, `${ownerA}@example.invalid`])
    await pool().query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Price A',$2)", [A, ownerA])
  })
  afterAll(async () => {
    // platform_audit_log is append-only: its rows stay (their model names carry this run's tag).
    await pool().query('DELETE FROM platform_ai_model_prices WHERE model LIKE $1', [`test-${tag}/%`])
    await pool().query('DELETE FROM platform_ai_price_holds WHERE model LIKE $1', [`test-${tag}/%`])
    await pool().query('DELETE FROM accounts WHERE id = $1', [A])
    await pool().query('DELETE FROM auth_users WHERE id = $1', [ownerA])
    clearPriceCache()
    vi.restoreAllMocks()
    await closeFixture()
    await disconnectDatabases()
  })

  it('applies a small move as a new row, keeps the old one, and audits it', async () => {
    const m = await priced(1_000_000, 2_000_000)
    expect(await refresh(m, 1_400_000, 2_000_000)).toBe('applied')
    expect(await prices(m)).toEqual([{ input: 1_000_000, output: 2_000_000, source: 'manual' }, { input: 1_400_000, output: 2_000_000, source: 'openrouter' }])
    expect(await inEffect(m)).toEqual([1_400_000, 2_000_000])
    const rows = await audits(m)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ admin_email: 'ai-price-refresh@system.bodhinox', action: 'ai_price.refreshed',
      detail: { input_micro_usd_per_mtok: 1_400_000, before: { input_micro_usd_per_mtok: 1_000_000, output_micro_usd_per_mtok: 2_000_000, source: 'manual' } } })
    expect(await holds(m)).toEqual([])
  })

  it('holds a large move: the old price stays, and there is one open hold however often it runs', async () => {
    const m = await priced(1_000_000, 2_000_000)
    expect(await refresh(m, 400_000, 2_000_000)).toBe('held')
    expect(await prices(m)).toHaveLength(1)
    expect(await inEffect(m)).toEqual([1_000_000, 2_000_000])
    const [first] = await holds(m)
    expect(first).toMatchObject({ status: 'open', cur_in: 1_000_000, cur_out: 2_000_000, new_in: 400_000, new_out: 2_000_000 })
    expect(await refresh(m, 400_000, 2_000_000)).toBe('held')
    const [again, ...more] = await holds(m)
    expect(more).toEqual([])
    expect((again.last_seen_at as Date).getTime()).toBeGreaterThan((first.last_seen_at as Date).getTime())
    expect(await refresh(m, 300_000, 2_000_000)).toBe('held')
    expect(await holds(m)).toEqual([expect.objectContaining({ id: first.id, status: 'open', new_in: 300_000 })])
    expect(await audits(m)).toEqual([])
  })

  it.each([
    ['exactly half up', [1_000_000, 1_000_000], [1_500_000, 1_000_000], 'applied'],
    ['half up and one more', [1_000_000, 1_000_000], [1_500_001, 1_000_000], 'held'],
    ['exactly half down', [1_000_000, 1_000_000], [500_000, 1_000_000], 'applied'],
    ['half down and one more', [1_000_000, 1_000_000], [499_999, 1_000_000], 'held'],
    ['free to paid', [0, 0], [1, 0], 'held'],
    ['paid to free', [1_000_000, 1_000_000], [0, 1_000_000], 'held'],
    ['only the output is large', [1_000_000, 1_000_000], [1_100_000, 2_000_000], 'held'],
  ] as const)('%s', async (_name, from, to, expected) => {
    const m = await priced(from[0], from[1])
    expect(await refresh(m, to[0], to[1])).toBe(expected)
    expect(isLargeMove(from[0], to[0]) || isLargeMove(from[1], to[1])).toBe(expected === 'held')
    expect(await prices(m)).toHaveLength(expected === 'held' ? 1 : 2)
  })

  it('changes a price by itself at most once in 20 hours; a price set by hand does not count', async () => {
    const recent = await priced(1_000_000, 1_000_000, { source: 'openrouter', ago: '19 hours' })
    expect(await refresh(recent, 1_100_000, 1_000_000)).toBe('skipped')
    expect(await prices(recent)).toHaveLength(1)
    const yesterday = await priced(1_000_000, 1_000_000, { source: 'openrouter', ago: '21 hours' })
    expect(await refresh(yesterday, 1_100_000, 1_000_000)).toBe('applied')
    const byHand = await priced(5_000_000, 5_000_000)
    await setPlatformAiPrice(ops, { provider: 'openrouter', model: byHand, kind: 'chat', inputMicroUsdPerMtok: 1_000_000, outputMicroUsdPerMtok: 1_000_000,
      reason: 'Set by hand in a test' })
    expect(await refresh(byHand, 1_100_000, 1_000_000)).toBe('applied')
  })

  it('never creates a first price, refuses impossible ones, and closes a hold OpenRouter took back', async () => {
    const none = `test-${tag}/never-priced`
    const call = (m: string, i: number, o: number) => getWorkerPrisma().$queryRaw<{ r: string }[]>`SELECT platform_ai_price_refresh(${m}::text, ${i}::bigint, ${o}::bigint) AS r`
    expect((await call(none, 1, 1))[0].r).toBe('no_price')
    expect(await prices(none)).toEqual([])
    await expect(call(none, -1, 1)).rejects.toThrow(/invalid_ai_price/)
    const m = await priced(1_000_000, 1_000_000)
    await refresh(m, 9_000_000, 1_000_000)
    expect(await refresh(m, 1_000_000, 1_000_000)).toBe('unchanged')
    expect((await holds(m)).map((h) => h.status)).toEqual(['superseded'])
    expect(await open(m)).toBeUndefined()
    expect(await prices(m)).toHaveLength(1)
    // A small move closes an open hold too.
    await refresh(m, 9_000_000, 1_000_000)
    expect(await refresh(m, 1_200_000, 1_000_000)).toBe('applied')
    expect((await holds(m)).map((h) => h.status)).toEqual(['superseded', 'superseded'])
  })

  it('approves exactly the numbers shown, once, and never rewrites what calls cost', async () => {
    const m = await priced(1_000_000, 2_000_000)
    await pool().query(`INSERT INTO ai_usage_log(account_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, key_source, cost_micro_usd, input_price, output_price)
      VALUES ($1, 'auto_reply', 'openai_compatible', $2, 1000, 100, 1100, 'platform', 1200, 1000000, 2000000)`, [A, m])
    const logged = async () => (await pool().query('SELECT l::text AS row FROM ai_usage_log l WHERE account_id = $1 AND model = $2', [A, m])).rows
    const before = await logged()
    expect(before).toHaveLength(1)
    expect(await refresh(m, 1_100_000, 2_000_000)).toBe('applied')
    expect(await logged()).toEqual(before)

    await refresh(m, 4_000_000, 2_000_000)
    const hold = await open(m)
    expect(hold).toMatchObject({ provider: 'openrouter', kind: 'chat', currentInput: 1_100_000, currentOutput: 2_000_000, proposedInput: 4_000_000, proposedOutput: 2_000_000 })
    await expect(answer(hold!.id, 'approve', 4_000_001, 2_000_000)).rejects.toMatchObject({ status: 409, code: 'ai_price_hold_changed' })
    await expect(answer(hold!.id, 'approve', 4_000_000, 2_000_000, 'short')).rejects.toMatchObject({ code: 'reason_required' })
    expect(await prices(m)).toHaveLength(2)
    expect((await holds(m))[0].status).toBe('open')

    expect(await answer(hold!.id, 'approve', 4_000_000, 2_000_000)).toEqual({ approved: true })
    expect((await prices(m)).at(-1)).toEqual({ input: 4_000_000, output: 2_000_000, source: 'openrouter' })
    expect(await inEffect(m)).toEqual([4_000_000, 2_000_000])
    expect(await logged()).toEqual(before)
    expect(await holds(m)).toEqual([expect.objectContaining({ status: 'approved', resolved_by: ops.email })])
    expect(await open(m)).toBeUndefined()
    await expect(answer(hold!.id, 'approve', 4_000_000, 2_000_000)).rejects.toMatchObject({ status: 409, code: 'ai_price_hold_not_open' })
    await expect(answer(randomUUID(), 'approve', 1, 1)).rejects.toMatchObject({ code: 'ai_price_hold_not_open' })
    expect((await audits(m)).map((a) => [a.action, a.admin_email])).toEqual([['ai_price.refreshed', 'ai-price-refresh@system.bodhinox'], ['ai_price.hold_approved', ops.email]])
    expect((await audits(m))[1].detail).toMatchObject({ input_micro_usd_per_mtok: 4_000_000, before: { input_micro_usd_per_mtok: 1_100_000 } })
    expect((await listPlatformAiPrices()).find((p) => p.model === m)).toMatchObject({ inputMicroUsdPerMtok: 4_000_000, source: 'openrouter' })
  })

  it('a dismissed change keeps the old price and is not asked again until the numbers change', async () => {
    const m = await priced(1_000_000, 1_000_000)
    await refresh(m, 3_000_000, 1_000_000)
    expect(await answer((await open(m))!.id, 'dismiss', 3_000_000, 1_000_000)).toEqual({ approved: false })
    expect(await prices(m)).toHaveLength(1)
    expect((await audits(m)).map((a) => a.action)).toEqual(['ai_price.hold_dismissed'])
    expect(await refresh(m, 3_000_000, 1_000_000)).toBe('dismissed')
    expect(await open(m)).toBeUndefined()
    await refresh(m, 3_500_000, 1_000_000)
    expect(await open(m)).toMatchObject({ proposedInput: 3_500_000 })
    expect((await holds(m)).map((h) => h.status)).toEqual(['dismissed', 'open'])
  })

  it('small moves cannot add up past half of the last price a person set or approved', async () => {
    const m = await priced(1_000_000, 1_000_000)
    // As if the last automatic change was more than a day ago, before the next run.
    const age = () => pool().query("UPDATE platform_ai_model_prices SET effective_from = effective_from - interval '21 hours' WHERE model = $1 AND source = 'openrouter'", [m])
    expect(await refresh(m, 600_000, 1_000_000)).toBe('applied')
    await age()
    // 25% below the price in effect, 55% below the one set by hand.
    expect(await refresh(m, 450_000, 1_000_000)).toBe('held')
    expect(await inEffect(m)).toEqual([600_000, 1_000_000])
    expect(await answer((await open(m))!.id, 'approve', 450_000, 1_000_000)).toEqual({ approved: true })
    await age()
    await pool().query("UPDATE platform_ai_price_holds SET resolved_at = resolved_at - interval '21 hours' WHERE model = $1", [m])
    // The approved price is the new reference.
    expect(await refresh(m, 300_000, 1_000_000)).toBe('applied')
    await age()
    expect(await refresh(m, 200_000, 1_000_000)).toBe('held')
  })

  it('refuses to approve a proposal not seen for 48 hours, until it is seen again; dismissing still works', async () => {
    const m = await priced(1_000_000, 1_000_000)
    await refresh(m, 3_000_000, 1_000_000)
    const { id } = (await open(m))!
    const unseen = () => pool().query("UPDATE platform_ai_price_holds SET last_seen_at = now() - interval '49 hours' WHERE id = $1", [id])
    await unseen()
    await expect(answer(id, 'approve', 3_000_000, 1_000_000)).rejects.toMatchObject({ status: 409, code: 'ai_price_hold_stale' })
    expect(await prices(m)).toHaveLength(1)
    expect(await refresh(m, 3_000_000, 1_000_000)).toBe('held')
    expect(await answer(id, 'approve', 3_000_000, 1_000_000)).toEqual({ approved: true })
    const gone = await priced(1_000_000, 1_000_000)
    await refresh(gone, 3_000_000, 1_000_000)
    const other = (await open(gone))!.id
    await pool().query("UPDATE platform_ai_price_holds SET last_seen_at = now() - interval '49 hours' WHERE id = $1", [other])
    expect(await answer(other, 'dismiss', 3_000_000, 1_000_000)).toEqual({ approved: false })
  })

  it('an approval and a refresh of the same model at the same time both finish, with one price in effect', async () => {
    const m = await priced(1_000_000, 1_000_000)
    await refresh(m, 3_000_000, 1_000_000)
    const { id } = (await open(m))!
    const results = await Promise.allSettled([answer(id, 'approve', 3_000_000, 1_000_000), refresh(m, 3_000_000, 1_000_000), refresh(m, 3_000_000, 1_000_000)])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
    expect(await prices(m)).toHaveLength(2)
    expect((await holds(m)).filter((h) => h.status === 'approved')).toHaveLength(1)
  })

  it('keeps the table and each function to its own role, and shows a workspace nothing', async () => {
    const m = await priced(1_000_000, 1_000_000)
    await refresh(m, 9_000_000, 1_000_000)
    const clients = { app: new pg.Client({ connectionString: databases!.app }), worker: new pg.Client({ connectionString: databases!.worker }),
      platform: new pg.Client({ connectionString: platformUrl }) }
    await Promise.all(Object.values(clients).map((c) => c.connect()))
    const denied = expect.objectContaining({ code: '42501' })
    const REFRESH = `SELECT platform_ai_price_refresh('${m}', 1, 1)`
    const LIST = 'SELECT * FROM crm_platform_ai_price_holds()'
    const RESOLVE = `SELECT crm_platform_ai_price_hold_resolve('x@y.test', 'reason long enough', '${randomUUID()}', true, 1, 1)`
    const TABLE = ['SELECT * FROM platform_ai_price_holds', "UPDATE platform_ai_price_holds SET status = 'approved'", 'DELETE FROM platform_ai_price_holds',
      `INSERT INTO platform_ai_price_holds(provider, model, kind, current_input_micro_usd_per_mtok, current_output_micro_usd_per_mtok, proposed_input_micro_usd_per_mtok,
        proposed_output_micro_usd_per_mtok) VALUES ('openrouter', 'x', 'chat', 1, 1, 1, 1)`]
    const PRICE_WRITE = `INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source)
      VALUES ('openrouter', '${m}', 'chat', 1, 1, now(), 'openrouter')`
    try {
      for (const sql of [REFRESH, LIST, RESOLVE, PRICE_WRITE, ...TABLE]) await expect(clients.app.query(sql), sql).rejects.toEqual(denied)
      for (const sql of [LIST, RESOLVE, PRICE_WRITE, ...TABLE]) await expect(clients.worker.query(sql), sql).rejects.toEqual(denied)
      for (const sql of [REFRESH, PRICE_WRITE, 'SELECT * FROM platform_ai_model_prices', ...TABLE]) await expect(clients.platform.query(sql), sql).rejects.toEqual(denied)
      expect((await clients.platform.query(LIST)).rows.some((r) => r.model === m)).toBe(true)
    } finally {
      await Promise.all(Object.values(clients).map((c) => c.end()))
    }
    // A signed-in owner's tenant session is the app role: refused, not merely empty.
    for (const table of ['platform_ai_price_holds', 'platform_ai_model_prices'])
      await expect(withTenant({ accountId: A, userId: ownerA, role: 'owner' }, (tx) => tx.$queryRawUnsafe(`SELECT * FROM ${table}`), getPrisma()), table)
        .rejects.toThrow(/permission denied/)
    expect(await prices(m)).toHaveLength(1)
  })
})
