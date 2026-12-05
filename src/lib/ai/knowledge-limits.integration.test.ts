// The AI knowledge limits per plan (knowledge_sources, knowledge_file_bytes, ai_context_tokens) on a
// real PostgreSQL: a source add is refused at the edge and parallel adds cannot pass it; sources over
// a lowered limit are kept; the fixed ceiling holds on an unlimited plan; another workspace never
// counts; the file size and context budget follow each workspace's own plan; the migration published
// the values on new plan versions without changing pinned subscribers. Isolated test database only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { aiContextTokens, countKnowledgeSources, knowledgeFileLimit } from '@/lib/billing/limits';
import { currentUsage } from '@/lib/billing/usage';
import { fitKnowledge, loadReplyContextTokens } from './agent-profile';
import { createFileSource, createSource, deleteSource, KnowledgeSourceError, listSources, MAX_SOURCES_PER_ACCOUNT } from './knowledge-sources';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const planA = `kblim_a_${randomUUID().slice(0, 8)}`, planB = `kblim_b_${randomUUID().slice(0, 8)}`;
const adminA: TenantContext = { accountId: A, userId: userA, role: 'admin' };
const adminB: TenantContext = { accountId: B, userId: userB, role: 'admin' };
const MB = 1024 * 1024;
let owner: pg.Client;

const setLimits = (plan: string, limits: Record<string, number | null>) =>
  owner.query('UPDATE plans SET limits=$2 WHERE id=$1', [plan, JSON.stringify(limits)]);
const sourceCount = async (account: string) =>
  Number((await owner.query('SELECT count(*) AS n FROM ai_knowledge_sources WHERE account_id=$1', [account])).rows[0].n);
const addText = (ctx: TenantContext, title: string) => createSource(ctx, { kind: 'text', title, content: `${title} text` });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI knowledge limits per plan, on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'KB limits test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'KB limits A',$2),($3,'KB limits B',$4)", [A, userA, B, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'admin')", [A, userA, B, userB]);
    // One plan per workspace, both with AI (the knowledge base needs the ai_assistant feature).
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'KB limits A','{"ai_assistant":true}','{}'),($2,'KB limits B','{"ai_assistant":true}','{}')`, [planA, planB]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active'),($3,$4,'active')", [A, planA, B, planB]);
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM ai_knowledge_documents WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM ai_knowledge_sources WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM usage_notices WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await setLimits(planA, {});
    await setLimits(planB, {});
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.query('DELETE FROM plans WHERE id = ANY($1::text[])', [[planA, planB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('refuses the source past the limit with the plan in plain words; the learned-answers source never counts', async () => {
    await setLimits(planA, { knowledge_sources: 3 });
    // The learned-answers source (one per workspace, created by the unanswered-question flow) is not added by a member.
    await owner.query(`INSERT INTO ai_knowledge_sources(account_id, kind, title, status) VALUES ($1, 'learning', 'Learned answers', 'ready')`, [A]);
    await addText(adminA, 'One');
    await createFileSource(adminA, { title: 'Two.pdf', text: 'two', bytes: 10 });
    await createSource(adminA, { kind: 'website', url: 'https://limits.example.org/' });
    const refused = await addText(adminA, 'Four').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PlanLimitError);
    expect((refused as Error).message).toBe('The KB limits A plan allows up to 3 knowledge sources. Upgrade for more.');
    await expect(createFileSource(adminA, { title: 'Four.pdf', text: 'four', bytes: 10 })).rejects.toBeInstanceOf(PlanLimitError);
    expect(await sourceCount(A)).toBe(4);
    expect(await withTenant(adminA, (tx) => countKnowledgeSources(tx, A))).toBe(3);
    expect((await withTenant(adminA, (tx) => currentUsage(tx, A))).knowledge_sources).toBe(3);
    expect(Number((await owner.query("SELECT crm_platform_usage_value($1,'knowledge_sources') AS v", [A])).rows[0].v)).toBe(3);
    expect((await owner.query("SELECT threshold FROM usage_notices WHERE account_id=$1 AND limit_key='knowledge_sources' ORDER BY threshold DESC LIMIT 1", [A]))
      .rows[0]?.threshold).toBe(100);
  });

  it('keeps every source when the limit is lowered; only new additions stop, and deleting makes room', async () => {
    await setLimits(planA, { knowledge_sources: 5 });
    const added = [];
    for (const title of ['One', 'Two', 'Three', 'Four']) added.push(await addText(adminA, title));
    await setLimits(planA, { knowledge_sources: 2 });
    await expect(addText(adminA, 'Five')).rejects.toBeInstanceOf(PlanLimitError);
    expect((await listSources(adminA)).map((s) => s.title).sort()).toEqual(['Four', 'One', 'Three', 'Two']);
    // Still over after one delete; under the limit after three.
    await deleteSource(adminA, added[0].id);
    await expect(addText(adminA, 'Five')).rejects.toBeInstanceOf(PlanLimitError);
    await deleteSource(adminA, added[1].id);
    await deleteSource(adminA, added[2].id);
    await addText(adminA, 'Five');
    expect(await sourceCount(A)).toBe(2);
  });

  it('lets exactly the remaining room through when many adds race for it', async () => {
    await setLimits(planA, { knowledge_sources: 4 });
    await addText(adminA, 'Existing');
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => i % 2
      ? addText(adminA, `Race ${i}`)
      : createFileSource(adminA, { title: `Race ${i}.txt`, text: `race ${i}`, bytes: 5 })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(PlanLimitError);
    expect(await sourceCount(A)).toBe(4);
  });

  it('holds the fixed ceiling on an unlimited plan, under the same lock', async () => {
    expect((await withTenant(adminA, (tx) => getEntitlements(tx, A))).limits.knowledge_sources).toBeNull();
    await owner.query(`INSERT INTO ai_knowledge_sources(account_id, kind, title, status)
      SELECT $1, 'text', 'Bulk ' || n, 'ready' FROM generate_series(1, $2::int - 1) n`, [A, MAX_SOURCES_PER_ACCOUNT]);
    const results = await Promise.allSettled([addText(adminA, 'Last a'), addText(adminA, 'Last b'), addText(adminA, 'Last c')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'limit_reached' });
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(KnowledgeSourceError);
    }
    expect(await sourceCount(A)).toBe(MAX_SOURCES_PER_ACCOUNT);
  });

  it('counts only the workspace own sources and reads only its own plan', async () => {
    await setLimits(planA, { knowledge_sources: 1, knowledge_file_bytes: 5 * MB, ai_context_tokens: 4000 });
    await setLimits(planB, { knowledge_sources: 2, knowledge_file_bytes: 20 * MB, ai_context_tokens: 8000 });
    await addText(adminA, 'A only');
    await expect(addText(adminA, 'A two')).rejects.toBeInstanceOf(PlanLimitError);
    // A at its limit never blocks B, and A's sources never count for B.
    await addText(adminB, 'B one');
    await addText(adminB, 'B two');
    await expect(addText(adminB, 'B three')).rejects.toBeInstanceOf(PlanLimitError);
    expect(await withTenant(adminB, (tx) => countKnowledgeSources(tx, B))).toBe(2);
    // B's transaction cannot count A's rows even when asked for A (row-level security).
    expect(await withTenant(adminB, (tx) => countKnowledgeSources(tx, A))).toBe(0);
    expect((await listSources(adminB)).map((s) => s.title).sort()).toEqual(['B one', 'B two']);

    const fileA = await withTenant(adminA, (tx) => knowledgeFileLimit(tx, A));
    expect(fileA.maxBytes).toBe(5 * MB);
    expect(fileA.refusal?.message).toBe('The KB limits A plan allows knowledge files up to 5 MB. Upgrade for larger files.');
    expect((await withTenant(adminB, (tx) => knowledgeFileLimit(tx, B))).maxBytes).toBe(20 * MB);
    expect(await withTenant(adminA, (tx) => aiContextTokens(tx, A))).toBe(4000);
    expect(await loadReplyContextTokens(adminB)).toBe(8000);
    // The worker role reads the same budget for the flow AI step.
    expect(await loadReplyContextTokens({ accountId: A, role: 'owner' }, (await import('@/lib/db/prisma')).getWorkerPrisma())).toBe(4000);
  });

  it('respects the context budget with the plan value, and the ceilings on an unlimited plan', async () => {
    await setLimits(planA, { ai_context_tokens: 1000 });
    const budget = await loadReplyContextTokens(adminA);
    const knowledge = Array.from({ length: 30 }, (_, i) => `fact ${i} `.padEnd(400, 'x')); // 100 tokens each
    expect(fitKnowledge(knowledge, { tokens: budget as number })).toHaveLength(10);
    expect(fitKnowledge(knowledge, { tokens: budget as number, history: [{ content: 'h'.repeat(2000) }] })).toHaveLength(5);
    await setLimits(planA, {});
    expect(await loadReplyContextTokens(adminA)).toBe(32_000);
    expect((await withTenant(adminA, (tx) => knowledgeFileLimit(tx, A)))).toEqual({ maxBytes: 50 * MB, refusal: null });
    // A plan without AI is refused before any size is given.
    await owner.query(`UPDATE plans SET features='{}' WHERE id=$1`, [planA]);
    try {
      await expect(withTenant(adminA, (tx) => knowledgeFileLimit(tx, A))).rejects.toBeInstanceOf(PlanLimitError);
      await expect(addText(adminA, 'No AI')).rejects.toBeInstanceOf(PlanLimitError);
    } finally {
      await owner.query(`UPDATE plans SET features='{"ai_assistant":true}' WHERE id=$1`, [planA]);
    }
  });

  it('published the limits on new free, basic, pro and scale versions; enterprise and pinned subscribers keep their terms', async () => {
    const expected = { free: [0, 0, 0], basic: [20, 5 * MB, 4000], pro: [100, 20 * MB, 8000], scale: [500, 50 * MB, 16000] } as const;
    for (const [id, [sources, file, context]] of Object.entries(expected)) {
      const rows = (await owner.query(`SELECT v.id::text AS version_id, v.version, p.current_version, v.limits->'knowledge_sources' AS s,
          v.limits->'knowledge_file_bytes' AS f, v.limits->'ai_context_tokens' AS c, v.limits->'knowledge_base_bytes' AS kb
        FROM plans p JOIN plan_versions v ON v.plan_id = p.id WHERE p.id=$1 ORDER BY v.version DESC`, [id])).rows;
      if (!rows.length) continue;
      const introduced = rows.findLastIndex((r) => r.s !== null);
      expect(rows[introduced], id).toMatchObject({ s: sources, f: file, c: context });
      // The version before keeps everything else and has none of the three keys.
      expect(rows[introduced + 1], id).toMatchObject({ s: null, f: null, c: null, kb: rows[introduced].kb });
    }
    const enterprise = (await owner.query("SELECT limits FROM plans WHERE id='enterprise'")).rows[0];
    if (enterprise) for (const key of ['knowledge_sources', 'knowledge_file_bytes', 'ai_context_tokens']) expect(enterprise.limits[key] ?? null).toBeNull();
    const keys = (await owner.query('SELECT crm_plan_limit_keys() AS k')).rows[0].k as string[];
    expect(keys).toEqual(expect.arrayContaining(['knowledge_sources', 'knowledge_file_bytes', 'ai_context_tokens']));

    // A basic subscriber pinned to the version before keeps unlimited (ceilinged) knowledge; a new one gets the new terms.
    const basic = (await owner.query(`SELECT v.id::text AS version_id, v.limits->'knowledge_sources' AS s FROM plan_versions v
      WHERE v.plan_id='basic' ORDER BY v.version DESC`)).rows;
    if (!basic.length) return;
    const previous = basic[basic.findLastIndex((r) => r.s !== null) + 1];
    await owner.query('UPDATE account_subscriptions SET plan_id=$2, plan_version_id=$3 WHERE account_id=$1', [A, 'basic', previous.version_id]);
    try {
      expect((await withTenant(adminA, (tx) => getEntitlements(tx, A))).limits.knowledge_sources).toBeNull();
      await owner.query('UPDATE account_subscriptions SET plan_version_id=NULL WHERE account_id=$1', [A]);
      const live = (await withTenant(adminA, (tx) => getEntitlements(tx, A))).limits;
      expect([live.knowledge_sources, live.knowledge_file_bytes, live.ai_context_tokens]).toEqual([20, 5 * MB, 4000]);
    } finally {
      await owner.query('UPDATE account_subscriptions SET plan_id=$2, plan_version_id=NULL WHERE account_id=$1', [A, planA]);
    }
  });
});
