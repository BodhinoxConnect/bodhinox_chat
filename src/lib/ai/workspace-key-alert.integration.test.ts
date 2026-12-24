// v1.3-c on PostgreSQL: failing calls on a workspace's own AI key, with the real roles, RLS and notifications.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases } from '@/lib/db/prisma'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { usagePeriod } from '@/lib/billing/usage'
import { AiError, type AiConfig } from './types'
import { generateReply, setAiTransportForTests } from './generate'
import { readUsageSummary } from './usage-summary'
import { clearWorkspaceKeyFailures, readWorkspaceKeyAlert, recordWorkspaceKeyFailure } from './workspace-key-alert'

const ownerUrl = process.env.TEST_DATABASE_URL
const appUrl = process.env.TEST_APP_DATABASE_URL
const workerUrl = process.env.TEST_WORKER_DATABASE_URL
if (appUrl) process.env.DATABASE_URL = appUrl
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl

const boss = randomUUID(), admin = randomUUID(), agent = randomUUID(), viewer = randomUUID()
const users = [boss, admin, agent, viewer]
const accounts: string[] = []
let db: pg.Client
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows

async function workspace(): Promise<string> {
  const id = randomUUID()
  accounts.push(id)
  await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Own key',$2)", [id, boss])
  await all(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer')
    ON CONFLICT DO NOTHING`, [id, boss, admin, agent, viewer])
  return id
}
const fail = async (accountId: string, code: string, times = 1) => {
  for (let i = 0; i < times; i++) await recordWorkspaceKeyFailure(accountId, new AiError('Customer wrote: 4111 secret', { code, status: 400 }))
}
const alerts = (accountId: string) => all('SELECT user_id, type, title, body, link FROM notifications WHERE account_id=$1 ORDER BY created_at, user_id', [accountId])
const row = async (accountId: string, code: string) =>
  (await all('SELECT count, window_count FROM ai_workspace_key_failures WHERE account_id=$1 AND code=$2', [accountId, code]))[0]
const as = (accountId: string, userId = admin, role: TenantContext['role'] = 'admin'): TenantContext => ({ accountId, userId, role })
const banner = (accountId: string) => withTenant(as(accountId), (tx) => readWorkspaceKeyAlert(tx, accountId))

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('own AI key failures on PostgreSQL (v1.3-c)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl })
    await db.connect()
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database')
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Own key', 'test-only-hash' FROM unnest($1::uuid[]) x", [users])
    await all("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) SELECT x, x::text || '@example.invalid', 'Own key', $2, 'agent' FROM unnest($1::uuid[]) x ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email", [users, await workspace()])
  })
  afterAll(async () => {
    if (db) {
      await all('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts])
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts])
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users])
      await db.end()
    }
    await disconnectDatabases()
  })
  afterEach(() => { vi.unstubAllEnvs(); setAiTransportForTests(null) })

  it('tells owners and admins once, on the third fixable failure, without customer text', async () => {
    const acc = await workspace()
    await fail(acc, 'invalid_key', 2)
    expect(await alerts(acc)).toEqual([])
    expect(await banner(acc)).toBeNull()
    await fail(acc, 'invalid_key')
    const raised = await alerts(acc)
    expect(raised.map((n) => n.user_id).sort()).toEqual([boss, admin].sort())
    for (const n of raised) expect(n).toMatchObject({ type: 'ai_key_failing', title: 'Your AI provider key is failing', link: '/settings?tab=ai-setup' })
    expect(JSON.stringify(raised)).not.toContain('secret')
    expect(await banner(acc)).toEqual({ code: 'invalid_key', since: expect.any(String) })
    await fail(acc, 'invalid_key', 2)
    expect(await alerts(acc)).toHaveLength(2)
    // A different code is a different problem.
    await fail(acc, 'quota_exceeded', 3)
    expect(await alerts(acc)).toHaveLength(4)
  })

  it('counts real calls through generateReply and throws the provider error unchanged', async () => {
    const acc = await workspace()
    const refused = new AiError('refused', { code: 'invalid_key', status: 401 })
    setAiTransportForTests({ chat: async () => { throw refused } } as unknown as Parameters<typeof setAiTransportForTests>[0])
    const config: AiConfig = { provider: 'openai', model: 'm', apiKey: 'k', baseUrl: null, systemPrompt: null, isActive: true, autoReplyEnabled: true,
      autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null, accountId: acc, keyMode: 'own', keySource: 'workspace' }
    const call = (over: Partial<AiConfig> = {}) => generateReply({ config: { ...config, ...over }, systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }] })
    for (let i = 0; i < 4; i++) await expect(call({ keySource: 'platform' })).rejects.toBe(refused)
    expect(await row(acc, 'invalid_key')).toBeUndefined()
    for (let i = 0; i < 4; i++) await expect(call({ keyMode: 'managed', keySource: 'platform' })).rejects.toBe(refused)
    expect(await row(acc, 'invalid_key')).toBeUndefined()
    for (let i = 0; i < 3; i++) await expect(call()).rejects.toBe(refused)
    expect(await alerts(acc)).toHaveLength(2)
  })

  it('starts a new window after 30 minutes', async () => {
    const acc = await workspace()
    await fail(acc, 'invalid_key', 2)
    await all("UPDATE ai_workspace_key_failures SET window_started_at=now()-interval '31 minutes' WHERE account_id=$1", [acc])
    await fail(acc, 'invalid_key')
    expect(await row(acc, 'invalid_key')).toEqual({ count: 3, window_count: 1 })
    expect(await alerts(acc)).toEqual([])
  })

  it('alerts on the tenth transient failure of the day, not the ninth', async () => {
    const acc = await workspace()
    await fail(acc, 'timeout', 9)
    expect(await alerts(acc)).toEqual([])
    await fail(acc, 'timeout', 3)
    expect(await alerts(acc)).toHaveLength(2)
  })

  it('sends one alert a day for codes that share the same advice', async () => {
    const acc = await workspace()
    await fail(acc, 'timeout', 10)
    await fail(acc, 'network_error', 10)
    expect(await alerts(acc)).toHaveLength(2)
    expect(await banner(acc)).toMatchObject({ code: 'network_error' })
    await fail(acc, 'invalid_base_url', 3)
    await fail(acc, 'blocked_url', 3)
    expect(await alerts(acc)).toHaveLength(4)
  })

  it('hides the banner once the failures stop, although the alert was today', async () => {
    const acc = await workspace()
    const last = (hours: number) => all("UPDATE ai_workspace_key_failures SET last_at=now()-make_interval(hours => $2::int) WHERE account_id=$1", [acc, hours])
    await fail(acc, 'timeout', 10)
    await last(2)
    expect(await banner(acc)).toMatchObject({ code: 'timeout' })
    await last(4)
    expect(await banner(acc)).toBeNull()
    await clearWorkspaceKeyFailures(acc)
    await fail(acc, 'invalid_key', 3)
    await last(23)
    expect(await banner(acc)).toMatchObject({ code: 'invalid_key' })
    await last(25)
    expect(await banner(acc)).toBeNull()
  })

  it('brings back only the banner when the same problem returns on the day it was cleared', async () => {
    const acc = await workspace()
    await fail(acc, 'quota_exceeded', 3)
    await clearWorkspaceKeyFailures(acc)
    expect(await banner(acc)).toBeNull()
    await fail(acc, 'quota_exceeded', 3)
    expect(await banner(acc)).toMatchObject({ code: 'quota_exceeded' })
    expect(await alerts(acc)).toHaveLength(2)
  })

  it('alerts again the next day, and the banner goes after two', async () => {
    const acc = await workspace()
    await fail(acc, 'invalid_key', 3)
    const back = (days: number) => all(`UPDATE ai_workspace_key_failures SET day=day-$2::int, alerted_day=alerted_day-$2::int, window_started_at=now()-interval '1 day' WHERE account_id=$1`, [acc, days])
    await back(1)
    await all("UPDATE notifications SET dedupe_key=dedupe_key || ':earlier' WHERE account_id=$1", [acc])
    expect(await banner(acc)).not.toBeNull()
    await back(1)
    expect(await banner(acc)).toBeNull()
    await fail(acc, 'invalid_key', 2)
    expect(await row(acc, 'invalid_key')).toEqual({ count: 2, window_count: 2 })
    expect(await alerts(acc)).toHaveLength(2)
    await fail(acc, 'invalid_key')
    expect(await alerts(acc)).toHaveLength(4)
  })

  it('counts six parallel failures exactly and alerts once', async () => {
    const acc = await workspace()
    await Promise.all(Array.from({ length: 6 }, () => fail(acc, 'invalid_key')))
    expect(await row(acc, 'invalid_key')).toEqual({ count: 6, window_count: 6 })
    expect(await alerts(acc)).toHaveLength(2)
  })

  it('keeps workspaces apart, and members read only', async () => {
    const a = await workspace(), b = await workspace()
    await fail(a, 'invalid_key', 3)
    expect(await alerts(b)).toEqual([])
    expect(await banner(b)).toBeNull()
    const rows = (ctx: TenantContext) => withTenant(ctx, (tx) => tx.$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM ai_workspace_key_failures`)
    expect(await rows(as(a))).toEqual([{ account_id: a }])
    expect(await rows(as(b))).toEqual([])
    for (const sql of [
      `INSERT INTO ai_workspace_key_failures(account_id,code,day) VALUES('${a}','timeout',current_date)`,
      'UPDATE ai_workspace_key_failures SET count=1', 'DELETE FROM ai_workspace_key_failures',
    ]) await expect(withTenant(as(a, boss, 'owner'), (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(/permission denied/)
    await fail(b, 'invalid_key')
    await clearWorkspaceKeyFailures(a)
    expect(await banner(a)).toBeNull()
    expect(await row(a, 'invalid_key')).toBeUndefined()
    expect(await row(b, 'invalid_key')).toEqual({ count: 1, window_count: 1 })
  })

  it('emails at once only with the v1.3-a switch on, for an admin who chose email', async () => {
    const instant = async (acc: string) => [
      await all('SELECT user_id, instant FROM notification_email_queue WHERE account_id=$1', [acc]),
      (await all("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='inbox.notification_instant_email'", [acc])).length,
    ]
    for (const [value, expected] of [['', [[{ user_id: admin, instant: false }], 0]], ['true', [[{ user_id: admin, instant: true }], 1]]] as const) {
      vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', value)
      const acc = await workspace()
      await all("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'ai_key_failing',true,true,false)", [acc, admin])
      await fail(acc, 'invalid_key', 3)
      expect(await alerts(acc)).toHaveLength(2)
      expect(await instant(acc)).toEqual(expected)
    }
  })

  it("forecasts the run-out from this month's usage, for admins; an own key uses no credits", async () => {
    const plan = `runway_${randomUUID().slice(0, 8)}`
    await all(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Runway','{"ai_assistant":true}','{"ai_messages":100,"ai_tokens_monthly":1000000}')`, [plan])
    const managed = await workspace(), own = await workspace()
    const [{ start }] = await all("SELECT date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS start")
    const day = (n: number) => new Date(start.getTime() + n * 86_400_000)
    for (const acc of [managed, own]) {
      await all("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active') ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, status='active'", [acc, plan])
      await all(`INSERT INTO ai_usage_log(account_id,mode,provider,model,prompt_tokens,completion_tokens,total_tokens,created_at)
        VALUES($1,'auto_reply','openai','m',250000,250000,500000,$2)`, [acc, start])
      await all("INSERT INTO usage_counters(account_id,metric,period,value) VALUES($1,'ai_tokens',$2,500000)", [acc, usagePeriod()])
    }
    // 25 of the plan's 100 credits.
    await all("INSERT INTO usage_counters(account_id,metric,period,value) VALUES($1,'ai_credit_quarters',$2,100)", [managed, usagePeriod()])
    const read = (ctx: TenantContext, at: Date) => withTenant(ctx, (tx) => readUsageSummary(tx, ctx.accountId, at))
    const summary = await read(as(managed), day(5))
    expect(summary.tokens).toMatchObject({ used: 500000, limit: 1000000, runs_out_at: day(10).toISOString() })
    expect(summary.credits).toMatchObject({ used: 25, limit: 100, runs_out_at: day(20).toISOString() })
    expect((await read(as(managed), day(2))).tokens.runs_out_at).toBeNull()
    const ownKey = await read(as(own), day(5))
    expect(ownKey.credits).toMatchObject({ used: 0, runs_out_at: null })
    expect(ownKey.tokens.runs_out_at).toBe(day(10).toISOString())
    // Below admin the usage log is not readable, so there is nothing to project from.
    expect((await read(as(managed, agent, 'agent'), day(5))).tokens.runs_out_at).toBeNull()
    await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[managed, own]])
    await all('DELETE FROM plans WHERE id=$1', [plan])
  })
})
