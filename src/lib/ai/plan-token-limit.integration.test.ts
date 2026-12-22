// The monthly AI token limit comes from the workspace's plan (fix-l; no code of its own): a plan with a number refuses
// the call that would pass it, a plan without one never does, one workspace's use never counts for another, and a new
// number published in Platform > Plans reaches a subscriber once it is moved to the new version. Isolated test database only.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, expect, describe, it } from 'vitest'
import { PlanLimitError } from '@/lib/billing/entitlements'
import { usagePeriod } from '@/lib/billing/usage'
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { moveSubscribers, previewPlan, publishPlan } from '@/lib/platform/plans'
import type { PlatformAdmin } from '@/types/platform'
import { reserveAi, settleAi } from './budget'
import { readBudgetView } from './budget-view'

const ownerUrl = process.env.TEST_DATABASE_URL
const appUrl = process.env.TEST_APP_DATABASE_URL
const workerUrl = process.env.TEST_WORKER_DATABASE_URL
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL
if (appUrl) process.env.DATABASE_URL = appUrl
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl

const tag = randomUUID().slice(0, 8)
const X = randomUUID(), Y = randomUUID(), ownerX = randomUUID(), ownerY = randomUUID()
const limited = `tokx_${tag}`, open = `toky_${tag}`
const admin: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `token-limit-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: randomUUID() }
let owner: pg.Client

const reserve = (account: string, tokens: number) => reserveAi(account, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens })
const view = (account: string, userId: string) => withTenant({ accountId: account, userId, role: 'admin' }, (tx) => readBudgetView(tx, account), getPrisma())
/** One finished call: reserved, then settled at its real use. */
const spend = async (account: string, tokens: number) => settleAi(await reserve(account, tokens), { tokens })
const used = async (account: string) => Number((await owner.query(
  "SELECT COALESCE(max(value),0)::bigint AS v FROM usage_counters WHERE account_id=$1 AND metric='ai_tokens' AND period=$2", [account, usagePeriod()])).rows[0].v)

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !platformUrl)('monthly AI token limit per plan on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl })
    await owner.connect()
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database')
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Token limit', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerX, ownerY]])
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Limit X',$2),($3,'Limit Y',$4)", [X, ownerX, Y, ownerY])
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [X, ownerX, Y, ownerY])
    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES
      ($1,'Limited',913,'{"ai_assistant":true}','{"ai_tokens_monthly":1000}'),($2,'Open',914,'{"ai_assistant":true}','{"ai_tokens_monthly":null}')`, [limited, open])
    await owner.query('INSERT INTO plan_versions(plan_id,version,features,limits) SELECT id,1,features,limits FROM plans WHERE id = ANY($1::text[])', [[limited, open]])
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id)
      SELECT s.account_id, v.plan_id, 'active', v.id FROM (VALUES ($1::uuid, $3::text), ($2::uuid, $4::text)) s(account_id, plan_id)
      JOIN plan_versions v ON v.plan_id = s.plan_id AND v.version = 1`, [X, Y, limited, open])
  })
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[X, Y]])
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[X, Y]])
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerX, ownerY]])
      await owner.query('DELETE FROM plan_versions WHERE plan_id = ANY($1::text[])', [[limited, open]])
      await owner.query('DELETE FROM plans WHERE id = ANY($1::text[])', [[limited, open]])
      await owner.end()
    }
    await disconnectDatabases()
  })

  it("holds each workspace to its own plan's number", async () => {
    // Y first, far past X's limit: it is never refused and never counts for X.
    await spend(Y, 600)
    await spend(Y, 6_000)
    await spend(X, 600)
    const refused = await reserve(X, 600).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(PlanLimitError)
    expect(refused).toMatchObject({ limitKey: 'ai_tokens_monthly' })
    // Nothing of the refused call stays held, and what still fits goes through.
    expect(await used(X)).toBe(600)
    await spend(X, 400)
    expect(await used(X)).toBe(1_000)
    await expect(reserve(X, 1)).rejects.toBeInstanceOf(PlanLimitError)
    expect(await used(Y)).toBe(6_600)
    expect(await view(X, ownerX)).toMatchObject({ plan_limit: 1000, limit: 1000 })
    expect(await view(Y, ownerY)).toMatchObject({ plan_limit: null })
  })

  it('a number published in Platform > Plans applies to a subscriber once it is moved to the new version', async () => {
    const draft = { features: { ai_assistant: true }, limits: { ai_tokens_monthly: 5000 } }
    const preview = await previewPlan(limited, draft)
    expect(await publishPlan(admin, limited, { ...draft, note: 'Raise the AI limit', previewHash: preview.preview_hash })).toEqual({ version: 2 })
    expect((await view(X, ownerX)).plan_limit).toBe(1000)
    expect(await moveSubscribers(admin, limited, { reason: 'Give subscribers the new AI limit', version: 2 })).toMatchObject({ moved: 1 })
    expect((await view(X, ownerX)).plan_limit).toBe(5000)
    await spend(X, 3_000)
    expect(await used(X)).toBe(4_000)
    expect((await view(Y, ownerY)).plan_limit).toBeNull()
  })
})
