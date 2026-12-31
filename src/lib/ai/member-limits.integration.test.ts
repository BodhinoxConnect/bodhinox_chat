// AI limits per team member on a real PostgreSQL (backlog 367): who asked is recorded, a member's limit holds under parallel calls,
// automatic work and other members are never held back, the month and the switch, a removed member, and who may read and write a
// limit (roles and tenancy, also in the database itself). Isolated test database only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { PlanLimitError } from '@/lib/billing/entitlements';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import { AiWorkspaceCapError, failAi, requireAiBudget, reserveAi, settleAi } from './budget';
import { AiMemberLimitError, readMemberLimits, recordAiMember, writeMemberLimit } from './member-limits';
import { AiError } from './types';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), agentA = randomUUID(), leaver = randomUUID();
const users = [ownerA, ownerB, agentA, leaver];
const asOwner: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
const asAgent: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
const by = { accountId: A, userId: ownerA };
const plan = `mlimit_${randomUUID().slice(0, 8)}`;
const saved = process.env.MEMBER_AI_LIMITS_ENABLED;
let owner: pg.Client;

const log = (tokens: number) => ({ conversationId: null, mode: 'draft' as const, provider: 'openai' as const, model: 'm', promptTokens: tokens, completionTokens: 0, totalTokens: tokens });
const reserve = (memberId: string | null, tokens: number, key: string = randomUUID(), account = A) => reserveAi(account, key, { site: 'draft', tokens, memberId });
const spend = async (memberId: string | null, tokens: number, key: string = randomUUID()) => settleAi(await reserve(memberId, tokens, key), { tokens, log: log(tokens) });
const setLimit = (userId: string | null, tokens: number | null) => withTenant(asOwner, (tx) => writeMemberLimit(tx, by, { userId, tokens }));
const usedBy = async (userId: string) => (await withTenant(asOwner, (tx) => readMemberLimits(tx, A))).members.find((m) => m.user_id === userId)?.used;
const events = async (key: string) => (await owner.query('SELECT state, requested_by, quantity::int AS quantity FROM usage_events WHERE account_id=$1 AND source_key=$2 AND metric=$3', [A, key, 'ai_tokens'])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI limits per team member on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Member limit test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Limits A',$2),($3,'Limits B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($1,$5,'agent')", [A, ownerA, B, ownerB, agentA]);
  });

  beforeEach(async () => {
    process.env.MEMBER_AI_LIMITS_ENABLED = 'true';
    for (const table of ['ai_usage_log', 'usage_events', 'usage_counters', 'usage_notices', 'ai_member_limits', 'ai_workspace_settings', 'member_preferences'])
      await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent') ON CONFLICT DO NOTHING", [A, leaver]);
  });
  afterEach(() => { if (saved === undefined) delete process.env.MEMBER_AI_LIMITS_ENABLED; else process.env.MEMBER_AI_LIMITS_ENABLED = saved; });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await owner.query('DELETE FROM plan_versions WHERE plan_id=$1', [plan]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('records who asked on the ledger and the usage log, and nobody for automatic work', async () => {
    await spend(agentA, 120, 'k-member');
    await spend(null, 80, 'k-automatic');
    expect(await events('k-member')).toEqual([{ state: 'settled', requested_by: agentA, quantity: 120 }]);
    expect(await events('k-automatic')).toEqual([{ state: 'settled', requested_by: null, quantity: 80 }]);
    const { rows } = await owner.query('SELECT source_key, requested_by FROM ai_usage_log WHERE account_id=$1 ORDER BY source_key', [A]);
    expect(rows).toEqual([{ source_key: 'k-automatic', requested_by: null }, { source_key: 'k-member', requested_by: agentA }]);
    expect(await usedBy(agentA)).toBe(120);
  });

  it('refuses a member over their limit with a 402 in their language, holds nothing and sends no plan notice', async () => {
    await setLimit(agentA, 1000);
    await spend(agentA, 900);
    const refused = reserve(agentA, 101, 'k-over');
    await expect(refused).rejects.toBeInstanceOf(AiMemberLimitError);
    await expect(refused).rejects.toBeInstanceOf(PlanLimitError);
    await expect(refused).rejects.toMatchObject({ status: 402, message: en.AiFallback.member_limit });
    expect(await events('k-over')).toEqual([]);
    expect((await owner.query('SELECT 1 FROM usage_notices WHERE account_id=$1', [A])).rows).toEqual([]);
    // The pre-check before knowledge search says the same.
    await expect(requireAiBudget(A, 'suggest', 101, undefined, agentA)).rejects.toBeInstanceOf(AiMemberLimitError);
    await expect(requireAiBudget(A, 'suggest', 100, undefined, agentA)).resolves.toBeUndefined();
    await owner.query("INSERT INTO member_preferences(account_id,user_id,language) VALUES($1,$2,'es')", [A, agentA]);
    await expect(reserve(agentA, 101)).rejects.toMatchObject({ status: 402, message: es.AiFallback.member_limit });
    // Exactly up to the limit is fine, and other members and automatic work go on.
    await expect(reserve(agentA, 100)).resolves.toBeTruthy();
    await expect(reserve(ownerA, 5000)).resolves.toBeTruthy();
    await expect(reserve(null, 5000)).resolves.toBeTruthy();
  });

  it('never lets parallel calls pass the limit together, on an unlimited plan', async () => {
    await setLimit(agentA, 1000);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => reserve(agentA, 300)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AiMemberLimitError);
    // A failed call gives its hold back.
    const [first] = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    await failAi(first, new AiError('refused', { status: 400 }), 400);
    await expect(reserve(agentA, 300)).resolves.toBeTruthy();
  });

  it('never lets parallel calls pass the limit together on a plan with a token limit, and holds each call once', async () => {
    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Member limit',915,'{"ai_assistant":true}','{"ai_tokens_monthly":1000}')`, [plan]);
    await owner.query('INSERT INTO plan_versions(plan_id,version,features,limits) SELECT id,1,features,limits FROM plans WHERE id=$1', [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id) SELECT $1,plan_id,'active',id FROM plan_versions WHERE plan_id=$2", [A, plan]);
    try {
      await setLimit(agentA, 600);
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => reserve(agentA, 300)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AiMemberLimitError);
      // 600 of the plan's 1000 are held: automatic work gets the rest and no more.
      await expect(reserve(null, 401)).rejects.not.toBeInstanceOf(AiMemberLimitError);
      await expect(reserve(null, 400)).resolves.toBeTruthy();
    } finally {
      await owner.query('DELETE FROM account_subscriptions WHERE account_id=$1', [A]);
    }
  });

  it("a member without a limit takes no room of the workspace's cap from automatic work, and is still recorded", async () => {
    await owner.query('INSERT INTO ai_workspace_settings(account_id,monthly_token_cap) VALUES($1,1000)', [A]);
    const draft = await reserve(agentA, 5000, 'k-no-limit');
    expect([draft.held.tokens, await events('k-no-limit')]).toEqual([false, []]);
    await expect(reserveAi(A, randomUUID(), { site: 'auto_reply', tokens: 900, workspaceCap: true })).resolves.toBeTruthy();
    await settleAi(draft, { tokens: 40, log: log(40) });
    expect(await events('k-no-limit')).toEqual([{ state: 'settled', requested_by: agentA, quantity: 40 }]);
  });

  it("uses the default for members without an own limit, and a member's own limit instead of it", async () => {
    await setLimit(null, 500);
    await expect(reserve(agentA, 501)).rejects.toBeInstanceOf(AiMemberLimitError);
    await setLimit(agentA, 2000);
    await expect(reserve(agentA, 1500)).resolves.toBeTruthy();
    await expect(reserve(ownerA, 501)).rejects.toBeInstanceOf(AiMemberLimitError);
    await setLimit(null, null);
    await expect(reserve(ownerA, 50_000)).resolves.toBeTruthy();
  });

  it("leaves the workspace's own cap as it is", async () => {
    await owner.query('INSERT INTO ai_workspace_settings(account_id,monthly_token_cap,member_monthly_tokens) VALUES($1,1000,900)', [A]);
    const held = (memberId: string | null, tokens: number) => reserveAi(A, randomUUID(), { site: 'assistant_task', tokens, workspaceCap: true, memberId });
    await expect(held(agentA, 1001)).rejects.toBeInstanceOf(AiWorkspaceCapError);
    await expect(held(agentA, 950)).rejects.toBeInstanceOf(AiMemberLimitError);
    await expect(held(agentA, 900)).resolves.toBeTruthy();
    await expect(held(null, 101)).rejects.toBeInstanceOf(AiWorkspaceCapError);
  });

  it('counts this India-time month only', async () => {
    await setLimit(agentA, 1000);
    await spend(agentA, 1000, 'k-month');
    await expect(reserve(agentA, 1)).rejects.toBeInstanceOf(AiMemberLimitError);
    await owner.query("UPDATE usage_events SET period=to_char((now() AT TIME ZONE 'Asia/Kolkata') - interval '1 month', 'YYYY-MM') WHERE account_id=$1 AND source_key='k-month'", [A]);
    expect(await usedBy(agentA)).toBe(0);
    await expect(reserve(agentA, 1000)).resolves.toBeTruthy();
  });

  it('checks nothing and holds nothing more while the switch is off, but still records who asked', async () => {
    await setLimit(agentA, 10);
    delete process.env.MEMBER_AI_LIMITS_ENABLED;
    const r = await reserve(agentA, 5000, 'k-off');
    expect(r.held).toEqual({ credits: false, tokens: false });
    expect(await events('k-off')).toEqual([]);
    await settleAi(r, { tokens: 5000, log: log(5000) });
    expect(await events('k-off')).toEqual([{ state: 'settled', requested_by: agentA, quantity: 5000 }]);
  });

  it('a failure to record who asked (a deploy before the migration) never reaches the call', async () => {
    const broken = { $transaction: async () => { throw new Error('column "requested_by" does not exist'); } } as unknown as PrismaClient;
    await expect(recordAiMember(A, agentA, 'k-any', broken)).resolves.toBeUndefined();
  });

  it('keeps the history of a removed member, drops their limit, and lets their account go', async () => {
    await setLimit(leaver, 700);
    await spend(leaver, 50, 'k-leaver');
    await owner.query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, leaver]);
    expect((await owner.query('SELECT 1 FROM ai_member_limits WHERE account_id=$1 AND user_id=$2', [A, leaver])).rows).toEqual([]);
    expect(await usedBy(leaver)).toBeUndefined();
    await owner.query('DELETE FROM auth_users WHERE id=$1', [leaver]);
    expect(await events('k-leaver')).toEqual([{ state: 'settled', requested_by: leaver, quantity: 50 }]);
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Member limit test','test-only-hash')", [leaver, `${leaver}@example.invalid`]);
  });

  it("refuses another workspace's member, in the code and in the database, and audits what was set", async () => {
    expect(await setLimit(ownerB, 1000)).toBe(false);
    await expect(owner.query('INSERT INTO ai_member_limits(account_id,user_id,monthly_tokens) VALUES($1,$2,5)', [A, ownerB])).rejects.toThrow(/ai_member_limits_member_fkey/);
    expect(await setLimit(agentA, 1000)).toBe(true);
    const audit = await owner.query("SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='ai.member_limit_updated' ORDER BY created_at DESC LIMIT 1", [A]);
    expect(audit.rows).toEqual([{ user_id: ownerA, resource_id: agentA, metadata: { monthly_tokens: 1000 } }]);
    // Workspace B sees and changes nothing of A.
    const b: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
    expect((await withTenant(b, (tx) => readMemberLimits(tx, B))).members.map((m) => m.user_id)).toEqual([ownerB]);
    expect(await withTenant(b, (tx) => tx.$queryRaw`SELECT * FROM ai_member_limits`)).toEqual([]);
    expect(await withTenant(b, (tx) => tx.$executeRaw`DELETE FROM ai_member_limits WHERE account_id=${A}::uuid`)).toBe(0);
  });

  it('the database lets only admins and owners read or set a limit', async () => {
    await setLimit(agentA, 1000);
    expect(await withTenant(asAgent, (tx) => tx.$queryRaw`SELECT * FROM ai_member_limits`)).toEqual([]);
    const agentBy = { accountId: A, userId: agentA };
    await expect(withTenant(asAgent, (tx) => writeMemberLimit(tx, agentBy, { userId: agentA, tokens: 999_999 }))).rejects.toThrow();
    await expect(withTenant(asAgent, (tx) => writeMemberLimit(tx, agentBy, { userId: null, tokens: 999_999 }))).rejects.toThrow();
    expect((await withTenant(asOwner, (tx) => readMemberLimits(tx, A))).members.find((m) => m.user_id === agentA)?.limit).toBe(1000);
  });
});
