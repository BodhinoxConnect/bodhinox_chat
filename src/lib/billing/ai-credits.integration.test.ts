// AI credits and the knowledge base size limit on a real PostgreSQL
// (20261221000000_ai_credits_knowledge_size): four helper actions are one credit;
// a reply past the plan and the packs is refused before the provider is called;
// packs are spent only past the plan, oldest-expiring first, carry across months
// and lapse when they end; two concurrent calls cannot both spend the last credit;
// a replayed source event meters once; pinned subscribers keep their terms; the
// knowledge base gate refuses past the limit and keeps what exists; another
// workspace's usage and packs never count. Isolated test database only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { reserveAi, settleAi } from '@/lib/ai/budget';
import { createSource, updateSourceContent } from '@/lib/ai/knowledge-sources';
import { getEntitlements, PlanLimitError } from './entitlements';
import { aiCreditState, currentUsage, knowledgeBaseBytes, usagePeriod } from './usage';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), C = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), ownerC = randomUUID();
const plan = `cred_${randomUUID().slice(0, 8)}`;
const adminA: TenantContext = { accountId: A, userId: ownerA, role: 'admin' };
const adminB: TenantContext = { accountId: B, userId: ownerB, role: 'admin' };
let owner: pg.Client;

const quarters = async (account: string) => Number((await owner.query(
  "SELECT COALESCE(max(value),0)::bigint AS v FROM usage_counters WHERE account_id=$1 AND metric='ai_credit_quarters' AND period=$2",
  [account, usagePeriod()])).rows[0].v);
const packUsed = async (id: string) => Number((await owner.query('SELECT used_quarters FROM add_ons WHERE id=$1', [id])).rows[0].used_quarters);
const addPack = async (account: string, credits: number, endsIn = "90 days", startedAgo = '0 days') => (await owner.query(
  `INSERT INTO add_ons(account_id, kind, quantity, status, starts_at, ends_at, created_at)
   VALUES($1, 'ai_messages', $2, 'active', now() - $4::interval, now() + $3::interval, now() - $4::interval) RETURNING id::text`,
  [account, credits, endsIn, startedAgo])).rows[0].id as string;
/** One metered call: reserve, the "provider", settle. The provider runs only when the reservation held. */
const call = async (account: string, site: 'auto_reply' | 'assistant_task', key = `req:${randomUUID()}`, provider = vi.fn()) => {
  const r = await reserveAi(account, key, { site, tokens: 10 });
  provider();
  await settleAi(r, { tokens: 10 });
  return r;
};
const setPlanCredits = (credits: number | null, kb: number | null = null) =>
  owner.query('UPDATE plans SET limits=$2 WHERE id=$1', [plan, JSON.stringify({ ai_messages: credits, knowledge_base_bytes: kb })]);
const resetMonth = async () => {
  await owner.query('DELETE FROM usage_events WHERE account_id = ANY($1::uuid[])', [[A, B]]);
  await owner.query('DELETE FROM usage_counters WHERE account_id = ANY($1::uuid[])', [[A, B]]);
  await owner.query('DELETE FROM usage_notices WHERE account_id = ANY($1::uuid[])', [[A, B]]);
  await owner.query('DELETE FROM add_ons WHERE account_id = ANY($1::uuid[])', [[A, B]]);
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI credits and knowledge base size on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Credits test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB, ownerC]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Credits A',$2),($3,'Credits B',$4),($5,'Credits C',$6)", [A, ownerA, B, ownerB, C, ownerC]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($5,$6,'owner')", [A, ownerA, B, ownerB, C, ownerC]);
    // A plan with AI (every AI call needs the ai_assistant feature); credits are what this suite meters.
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Credits','{"ai_assistant":true}','{}')`, [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$3,'active'),($2,$3,'active')", [A, B, plan]);
  });

  beforeEach(resetMonth);

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B, C]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B, C]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB, ownerC]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('four helper actions are one credit; a reply is one; the meter shows whole credits', async () => {
    await setPlanCredits(10);
    for (let i = 0; i < 4; i++) await call(A, 'assistant_task');
    expect(await quarters(A)).toBe(4);
    await call(A, 'assistant_task');
    expect((await withTenant(adminA, (tx) => currentUsage(tx, A))).ai_messages).toBe(1.3); // 1.25 shown to one decimal
    await call(A, 'auto_reply');
    expect(await quarters(A)).toBe(9);
    // The platform usage view counts whole credits.
    expect(Number((await owner.query("SELECT crm_platform_usage_value($1,'ai_messages') AS v", [A])).rows[0].v)).toBe(2);
  });

  it('a reply at the limit is refused before the provider is called; a helper that still fits is not', async () => {
    await setPlanCredits(2);
    await call(A, 'auto_reply');
    await call(A, 'assistant_task');
    await call(A, 'assistant_task');
    await call(A, 'assistant_task'); // 7 of 8 quarters
    const provider = vi.fn();
    await expect(call(A, 'auto_reply', undefined, provider)).rejects.toBeInstanceOf(PlanLimitError);
    expect(provider).not.toHaveBeenCalled();
    await call(A, 'assistant_task', undefined, provider);
    expect(provider).toHaveBeenCalledTimes(1);
    await expect(call(A, 'assistant_task')).rejects.toBeInstanceOf(PlanLimitError);
    expect(await quarters(A)).toBe(8);
    // The refusal sent the 100% notice, measured on plan plus pack credits.
    expect((await owner.query("SELECT threshold FROM usage_notices WHERE account_id=$1 AND limit_key='ai_messages' ORDER BY threshold", [A])).rows
      .map((r) => r.threshold)).toEqual([80, 100]);
  });

  it('spends packs only past the plan, oldest-expiring first; unused credits carry across months; a pack lapses when it ends', async () => {
    await setPlanCredits(1);
    const later = await addPack(A, 2, '80 days');
    const sooner = await addPack(A, 1, '10 days', '80 days');
    await call(A, 'auto_reply'); // the plan's credit
    expect([await packUsed(sooner), await packUsed(later)]).toEqual([0, 0]);
    await call(A, 'assistant_task'); // past the plan: the pack ending first
    expect([await packUsed(sooner), await packUsed(later)]).toEqual([1, 0]);
    await call(A, 'auto_reply'); // 3 left in the sooner pack, 1 more from the later one
    expect([await packUsed(sooner), await packUsed(later)]).toEqual([4, 1]);
    expect((await withTenant(adminA, (tx) => aiCreditState(tx, A))).packQuarters).toBe(7);

    // A new IST month: the plan's credit is used first again, the packs keep what is left.
    await owner.query("UPDATE usage_counters SET period='2000-01' WHERE account_id=$1", [A]);
    await call(A, 'auto_reply');
    expect(await packUsed(later)).toBe(1);
    await call(A, 'auto_reply');
    expect(await packUsed(later)).toBe(5);

    // Day 90: the pack has ended, its last 3 quarters lapse and nothing is left to spend.
    await owner.query("UPDATE add_ons SET starts_at = now() - interval '90 days', ends_at = now() - interval '1 second' WHERE id=$1", [later]);
    expect((await withTenant(adminA, (tx) => aiCreditState(tx, A))).packQuarters).toBe(0);
    await expect(call(A, 'assistant_task')).rejects.toBeInstanceOf(PlanLimitError);
    expect(await packUsed(later)).toBe(5);
  });

  it('two concurrent calls cannot both spend the last credit, and the pack is drawn once per call', async () => {
    await setPlanCredits(1);
    await call(A, 'auto_reply');
    const pack = await addPack(A, 1);
    const provider = vi.fn();
    const results = await Promise.allSettled([1, 2, 3].map(() => call(A, 'auto_reply', undefined, provider)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof PlanLimitError)).toHaveLength(2);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await packUsed(pack)).toBe(4);
    expect(await quarters(A)).toBe(8);
  });

  it('a replayed source event meters once and draws from the packs once', async () => {
    await setPlanCredits(0);
    const pack = await addPack(A, 5);
    await call(A, 'auto_reply', 'inbound:wamid.replay');
    await call(A, 'auto_reply', 'inbound:wamid.replay');
    await call(A, 'auto_reply', 'inbound:wamid.replay');
    expect(await quarters(A)).toBe(4);
    expect(await packUsed(pack)).toBe(4);
  });

  it('a workspace without a limit reserves nothing and still meters its quarter credits', async () => {
    await setPlanCredits(null);
    const r = await call(A, 'assistant_task');
    expect(r.held).toEqual({ credits: false, tokens: false });
    expect(await quarters(A)).toBe(1);
  });

  it("never counts another workspace's usage or packs", async () => {
    await setPlanCredits(1);
    const packB = await addPack(B, 10);
    await call(B, 'auto_reply');
    await call(B, 'auto_reply'); // past B's plan: from B's pack
    expect(await packUsed(packB)).toBe(4);
    expect(await quarters(A)).toBe(0);
    expect(await withTenant(adminA, (tx) => aiCreditState(tx, A))).toEqual({ usedQuarters: 0, packQuarters: 0 });
    await call(A, 'auto_reply');
    await expect(call(A, 'assistant_task')).rejects.toBeInstanceOf(PlanLimitError);
    expect(await packUsed(packB)).toBe(4);
    // B's own state is unchanged by A.
    expect(await withTenant(adminB, (tx) => aiCreditState(tx, B))).toEqual({ usedQuarters: 8, packQuarters: 36 });
    // Settling A's key from B's scope settles nothing in A and draws nothing from B.
    await setPlanCredits(5);
    const held = await reserveAi(A, 'req:cross-credit', { site: 'auto_reply', tokens: 1 });
    await settleAi({ ...held, accountId: B }, { tokens: 1 });
    expect((await owner.query("SELECT state FROM usage_events WHERE account_id=$1 AND metric='ai_credit_quarters' AND source_key='req:cross-credit'", [A])).rows)
      .toEqual([{ state: 'reserved' }]);
    expect(await packUsed(packB)).toBe(4);
  });

  it('the knowledge base gate refuses a source past the limit and keeps the existing ones', async () => {
    await setPlanCredits(null, 100);
    const first = await createSource(adminA, { kind: 'text', title: 'Hours', content: 'x'.repeat(60) });
    expect(await withTenant(adminA, (tx) => knowledgeBaseBytes(tx, A))).toBe(60);
    // UTF-8 bytes, not characters: 25 two-byte characters are 50 bytes.
    await expect(createSource(adminA, { kind: 'text', title: 'Menu', content: 'é'.repeat(25) })).rejects.toBeInstanceOf(PlanLimitError);
    // Growing the existing source past the limit is refused too; shrinking it always saves.
    await expect(updateSourceContent(adminA, first.id, { title: 'Hours', content: 'y'.repeat(101) })).rejects.toBeInstanceOf(PlanLimitError);
    await updateSourceContent(adminA, first.id, { title: 'Hours', content: 'z'.repeat(20) });
    await createSource(adminA, { kind: 'text', title: 'Menu', content: 'é'.repeat(25) });
    const rows = (await owner.query('SELECT title, byte_size::int AS b FROM ai_knowledge_sources WHERE account_id=$1 ORDER BY title', [A])).rows;
    expect(rows).toEqual([{ title: 'Hours', b: 20 }, { title: 'Menu', b: 50 }]);
    expect(Number((await owner.query("SELECT crm_platform_usage_value($1,'knowledge_base_bytes') AS v", [A])).rows[0].v)).toBe(70);
    // A lower limit never deletes: the sources stay, only additions stop.
    await setPlanCredits(null, 10);
    await expect(createSource(adminA, { kind: 'text', title: 'More', content: 'a' })).rejects.toBeInstanceOf(PlanLimitError);
    expect(Number((await owner.query('SELECT count(*) AS n FROM ai_knowledge_sources WHERE account_id=$1', [A])).rows[0].n)).toBe(2);
    // Another workspace's knowledge base never counts.
    expect(await withTenant(adminB, (tx) => knowledgeBaseBytes(tx, B))).toBe(0);
    await setPlanCredits(null, 100);
    await createSource(adminB, { kind: 'text', title: 'B', content: 'b'.repeat(90) });
  });

  it('publishes the knowledge base size on new basic, pro and scale versions; pinned subscribers keep their old terms', async () => {
    const versions = (await owner.query(`SELECT p.id, v.id::text AS version_id, v.version, v.limits->'knowledge_base_bytes' AS kb, p.current_version
      FROM plans p JOIN plan_versions v ON v.plan_id = p.id WHERE p.id IN ('basic','pro','scale') ORDER BY p.id, v.version DESC`)).rows;
    for (const [id, bytes] of [['basic', 26214400], ['pro', 262144000], ['scale', 1073741824]] as const) {
      // Later versions (the feature locks, 20261226000000) keep the size; the version before it had none.
      const own = versions.filter((v) => v.id === id);
      expect(own[0]).toMatchObject({ version: own[0].current_version, kb: bytes });
      const introduced = own.findLastIndex((v) => v.kb !== null);
      expect(own[introduced].kb).toBe(bytes);
      expect(own[introduced + 1].kb).toBeNull();
    }
    for (const id of ['free', 'enterprise']) {
      const row = (await owner.query("SELECT limits->'knowledge_base_bytes' AS kb FROM plans WHERE id=$1", [id])).rows[0];
      if (row) expect(row.kb).toBeNull();
    }
    // A subscriber pinned to the previous basic version keeps an unlimited knowledge base; a new one gets 25 MB.
    const basicVersions = versions.filter((v) => v.id === 'basic');
    const previousBasic = basicVersions[basicVersions.findLastIndex((v) => v.kb !== null) + 1];
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id) VALUES($1,'basic','active',$2)", [C, previousBasic.version_id]);
    const ctxC: TenantContext = { accountId: C, userId: ownerC, role: 'owner' };
    expect((await withTenant(ctxC, (tx) => getEntitlements(tx, C))).limits.knowledge_base_bytes).toBeNull();
    await owner.query('UPDATE account_subscriptions SET plan_version_id=NULL WHERE account_id=$1', [C]);
    expect((await withTenant(ctxC, (tx) => getEntitlements(tx, C))).limits.knowledge_base_bytes).toBe(26214400);
    await owner.query('DELETE FROM account_subscriptions WHERE account_id=$1', [C]);
  });
});
