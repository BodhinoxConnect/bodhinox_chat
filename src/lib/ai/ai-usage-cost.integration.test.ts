// AI cost accounting on a real PostgreSQL (20270105000000_ai_usage_cost, managed AI PR 2): settleAi
// stores what a call cost at the price in effect (NULL without a price) and whose key paid; a
// replayed source event writes its usage rows once; a failed settle never fails the reply;
// knowledge embeddings write one 'embedding' row each and never touch credits or AI tokens;
// another workspace and a member below admin read nothing; and the money columns and the price
// table never reach the app role, so no workspace API can return them. Isolated test database only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { reserveAi, settleAi } from './budget';
import { clearPriceCache, recordEmbeddingUsage } from './pricing';
import { readUsageSummary } from './usage-summary';
import { usagePeriod } from '@/lib/billing/usage';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), agentUser = randomUUID();
const plan = `cost_${randomUUID().slice(0, 8)}`;
const adminA: TenantContext = { accountId: A, userId: ownerA, role: 'admin' };
const adminB: TenantContext = { accountId: B, userId: ownerB, role: 'admin' };
const agentA: TenantContext = { accountId: A, userId: agentUser, role: 'agent' };
let owner: pg.Client;

type Row = { mode: string; key_source: string | null; cost: string | null; input_price: string | null; output_price: string | null;
  prompt_tokens: number; completion_tokens: number; model: string; source_key: string | null };
const rows = async (account: string) => (await owner.query<Row>(
  `SELECT mode, key_source, cost_micro_usd::text AS cost, input_price::text, output_price::text, prompt_tokens, completion_tokens, model, source_key
   FROM ai_usage_log WHERE account_id=$1 ORDER BY created_at, log_seq`, [account])).rows;
const counter = async (account: string, metric: string) => Number((await owner.query(
  'SELECT COALESCE(max(value),0)::bigint AS v FROM usage_counters WHERE account_id=$1 AND metric=$2 AND period=$3',
  [account, metric, usagePeriod()])).rows[0].v);
const chatLog = (model: string, promptTokens: number, completionTokens: number) => ({
  conversationId: null, mode: 'auto_reply' as const, provider: 'anthropic' as const, model, promptTokens, completionTokens,
  totalTokens: promptTokens + completionTokens,
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI cost accounting on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Cost test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB, agentUser]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Cost A',$2),($3,'Cost B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($1,$5,'agent')", [A, ownerA, B, ownerB, agentUser]);
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Cost','{"ai_assistant":true}','{"ai_messages":100}')`, [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$3,'active'),($2,$3,'active')", [A, B, plan]);
  });

  beforeEach(async () => {
    clearPriceCache();
    for (const table of ['ai_usage_log', 'usage_events', 'usage_counters', 'usage_notices']) {
      await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    }
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB, agentUser]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('stores the cost at the price in effect and whose key paid; an unknown model stores NULL cost', async () => {
    const r = await reserveAi(A, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 6000 });
    await settleAi(r, { tokens: 5250, log: chatLog('claude-haiku-5-5', 5000, 250) });
    const unknown = await reserveAi(A, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 100 });
    await settleAi(unknown, { tokens: 20, log: chatLog('claude-unpriced-model', 10, 10) });
    const [priced, unpriced] = await rows(A);
    // 5,000 x $0.10/M + 250 x $0.50/M = 625 micro-USD, from the seeded Haiku 5.5 price.
    expect(priced).toMatchObject({ mode: 'auto_reply', key_source: 'workspace', cost: '625', input_price: '100000', output_price: '500000' });
    expect(unpriced).toMatchObject({ key_source: 'workspace', cost: null, input_price: null, output_price: null });
  });

  it('a replayed source event writes its usage rows once and meters once', async () => {
    const key = `inbound:${randomUUID()}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await reserveAi(A, key, { site: 'auto_reply', tokens: 100 });
      await settleAi(r, { tokens: 30, log: [chatLog('claude-haiku-5-5', 20, 10), chatLog('claude-haiku-5-5', 5, 5)] });
    }
    const written = await rows(A);
    expect(written).toHaveLength(2);
    expect(written.every((row) => row.source_key === key)).toBe(true);
    expect(await counter(A, 'ai_credit_quarters')).toBe(4);
    expect(await counter(A, 'ai_tokens')).toBe(30);
  });

  it('a settle that cannot reach the database never fails the reply', async () => {
    const r = await reserveAi(A, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 100 });
    const broken = { $transaction: async () => { throw new Error('connection lost') } } as unknown as PrismaClient;
    const reply = async () => {
      await settleAi({ ...r, db: broken }, { tokens: 30, log: chatLog('claude-haiku-5-5', 20, 10) });
      return 'sent';
    };
    await expect(reply()).resolves.toBe('sent');
    expect(await rows(A)).toEqual([]);
  });

  it('meters a knowledge embedding as one platform-cost row: never credits, never the workspace\'s AI tokens', async () => {
    await recordEmbeddingUsage(A, { tokens: 1200, model: 'text-embedding-3-small', keySource: 'workspace' });
    await recordEmbeddingUsage(A, { tokens: 0, model: 'text-embedding-3-small', keySource: 'workspace' });
    const written = await rows(A);
    expect(written).toEqual([expect.objectContaining({ mode: 'embedding', key_source: 'workspace', prompt_tokens: 1200, completion_tokens: 0,
      cost: '24', input_price: '20000', source_key: null })]);
    expect(await counter(A, 'ai_tokens')).toBe(0);
    expect(await counter(A, 'ai_credit_quarters')).toBe(0);
    // The workspace's Usage view shows it under knowledge indexing, outside its AI tokens.
    const summary = await withTenant(adminA, (tx) => readUsageSummary(tx, A));
    expect(summary.by_feature.knowledge).toEqual({ calls: 1, tokens: 1200 });
    expect(summary.tokens.used).toBe(0);
  });

  it('workspace B cannot read A\'s rows, and a member below admin reads nothing', async () => {
    const r = await reserveAi(A, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 100 });
    await settleAi(r, { tokens: 30, log: chatLog('claude-haiku-5-5', 20, 10) });
    const visible = (ctx: TenantContext, account: string) => withTenant(ctx, (tx) =>
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_usage_log WHERE account_id=${account}::uuid`);
    expect((await visible(adminA, A))[0].n).toBe(1);
    expect((await visible(adminB, A))[0].n).toBe(0);
    expect((await visible(agentA, A))[0].n).toBe(0);
    const summaryB = await withTenant(adminB, (tx) => readUsageSummary(tx, A));
    expect(summaryB.by_feature.replies.calls).toBe(0);
    const summaryAgent = await withTenant(agentA, (tx) => readUsageSummary(tx, A));
    expect(summaryAgent.by_feature.replies.calls).toBe(0);
  });

  it('never lets the app role read money: no cost columns, no price table; the summary carries none', async () => {
    const r = await reserveAi(A, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 100 });
    await settleAi(r, { tokens: 30, log: chatLog('claude-haiku-5-5', 20, 10) });
    for (const column of ['cost_micro_usd', 'input_price', 'output_price', 'source_key', 'log_seq']) {
      await expect(withTenant(adminA, (tx) => tx.$queryRawUnsafe(`SELECT ${column} FROM ai_usage_log LIMIT 1`)), column).rejects.toThrow();
    }
    await expect(withTenant(adminA, (tx) => tx.$queryRawUnsafe('SELECT * FROM ai_usage_log LIMIT 1'))).rejects.toThrow();
    await expect(withTenant(adminA, (tx) => tx.$queryRaw`SELECT count(*) FROM platform_ai_model_prices`)).rejects.toThrow();
    // The worker (settleAi) reads prices but cannot change them.
    await expect(getWorkerPrisma().$queryRaw`SELECT count(*) FROM platform_ai_model_prices`).resolves.toBeDefined();
    await expect(withTenant(adminA, (tx) => tx.$executeRaw`UPDATE platform_ai_model_prices SET input_micro_usd_per_mtok=0`, getWorkerPrisma())).rejects.toThrow();
    const summary = await withTenant(adminA, (tx) => readUsageSummary(tx, A));
    expect(summary.by_feature.replies).toEqual({ calls: 1, tokens: 30 });
    expect(summary.credits.used).toBe(1);
    expect(JSON.stringify(summary)).not.toMatch(/cost|price|micro|usd/i);
  });
});
