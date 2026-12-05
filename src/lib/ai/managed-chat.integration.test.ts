// Managed chat (managed AI PR 5, migration 20270115000000_ai_key_mode) on a real PostgreSQL.
//   - deploy changes nothing: a row saved before key_mode existed reads 'own' and keeps its own provider and key,
//     even when the platform has a chat key; the migration updates no ai_configs row
//   - two workspaces never share config: A on Bodhinox AI, B on its own key; neither client reads the other's row
//   - credits are held once per inbound message on the platform key; the workspace's own key costs none but its
//     tokens are counted; the usage row says whose key ran
//   - a failed Bodhinox AI call leaves one alert row per workspace, day and reason code for the console (no content)
//   - the app role can read neither the platform key nor the alert rows, nor call their functions
// Isolated test database only.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { usagePeriod } from '@/lib/billing/usage';
import { clearPlatformAiCache, listPlatformChatFailures } from '@/lib/platform/ai';
import { encrypt } from '@/lib/whatsapp/encryption';
import { reserveAi, settleAi } from './budget';
import { recordPlatformChatFailure } from './platform-alert';
import { resolveAiRuntime } from './runtime';
import { AiError } from './types';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const A = randomUUID(), B = randomUUID(), L = randomUUID();
const users = [randomUUID(), randomUUID(), randomUUID()];
const plan = `managed_${randomUUID().slice(0, 8)}`;
const tag = randomUUID().slice(0, 8);
const PLATFORM_KEY = `sk-ant-platform-${tag}`;
const KEY_B = `sk-own-b-${tag}`;
const KEY_L = `sk-own-legacy-${tag}`;
let owner: pg.Client;

const dbFor = (accountId: string) => createAdminClient({ accountId, role: 'owner' });
const counter = async (account: string, metric: string) => Number((await owner.query(
  'SELECT COALESCE(max(value),0)::bigint AS v FROM usage_counters WHERE account_id=$1 AND metric=$2 AND period=$3',
  [account, metric, usagePeriod()])).rows[0].v);
const keySources = async (account: string) => (await owner.query<{ key_source: string }>(
  'SELECT key_source FROM ai_usage_log WHERE account_id=$1 ORDER BY created_at, log_seq', [account])).rows.map((r) => r.key_source);
const log = (provider: 'anthropic' | 'openai') => ({
  conversationId: null, mode: 'auto_reply' as const, provider, model: 'm', promptTokens: 100, completionTokens: 20, totalTokens: 120,
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !platformUrl)('managed chat on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Managed test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Managed A',$4),($2,'Own B',$5),($3,'Legacy L',$6)", [A, B, L, ...users]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$4,'owner'),($2,$5,'owner'),($3,$6,'owner')", [A, B, L, ...users]);
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Managed','{"ai_assistant":true}','{"ai_messages":100}')`, [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) SELECT x,$2,'active' FROM unnest($1::uuid[]) x", [[A, B, L], plan]);
    // L: a row exactly as saved before this migration (no key_mode in the insert).
    await owner.query("INSERT INTO ai_configs(account_id, provider, model, api_key, is_active) VALUES ($1, 'openai', 'gpt-legacy', $2, true)", [L, encrypt(KEY_L)]);
    await owner.query(`INSERT INTO ai_configs(account_id, provider, model, api_key, is_active, key_mode)
      VALUES ($1, 'anthropic', 'claude-haiku-5-5', NULL, true, 'managed'), ($2, 'openai', 'gpt-own', $3, true, 'own')`, [A, B, encrypt(KEY_B)]);
    await owner.query("DELETE FROM platform_ai_settings WHERE kind='chat'");
    await owner.query(`INSERT INTO platform_ai_settings(kind, provider, model, api_key, key_hint, status, key_changed_at, updated_by)
      VALUES ('chat', 'anthropic', 'claude-haiku-5-5', $1, 'P001', 'active', now(), 'ops@bodhinox.test')`, [encrypt(PLATFORM_KEY)]);
    clearPlatformAiCache();
  });

  beforeEach(async () => {
    for (const table of ['ai_usage_log', 'usage_events', 'usage_counters', 'usage_notices', 'platform_ai_chat_failures']) {
      await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B, L]]);
    }
  });

  afterAll(async () => {
    if (owner) {
      await owner.query("DELETE FROM platform_ai_settings WHERE kind='chat'");
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B, L]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B, L]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    clearPlatformAiCache();
    await disconnectDatabases();
  });

  it("deploy changes nothing: an existing row reads 'own' and keeps its provider and key while the platform has a chat key", async () => {
    const sql = readFileSync(resolve('prisma/migrations/20270115000000_ai_key_mode/migration.sql'), 'utf8');
    expect(sql).not.toMatch(/UPDATE\s+ai_configs/i);
    const { rows } = await owner.query<{ key_mode: string }>('SELECT key_mode FROM ai_configs WHERE account_id=$1', [L]);
    expect(rows[0].key_mode).toBe('own');
    const config = await resolveAiRuntime(dbFor(L), L);
    expect(config).toMatchObject({ provider: 'openai', model: 'gpt-legacy', apiKey: KEY_L, keySource: 'workspace', keyMode: 'own' });
    // An own row still needs its key; only a managed row may store none.
    await expect(owner.query("UPDATE ai_configs SET api_key = NULL WHERE account_id=$1", [L])).rejects.toThrow(/ai_configs_api_key_or_managed_check/);
    await expect(owner.query("UPDATE ai_configs SET key_mode = 'platform' WHERE account_id=$1", [L])).rejects.toThrow(/ai_configs_key_mode_check/);
  });

  it('two workspaces never share config: A runs on Bodhinox AI, B on its own key, and neither reads the other', async () => {
    const a = await resolveAiRuntime(dbFor(A), A);
    const b = await resolveAiRuntime(dbFor(B), B);
    expect(a).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: PLATFORM_KEY, keySource: 'platform', accountId: A });
    expect(b).toMatchObject({ provider: 'openai', model: 'gpt-own', apiKey: KEY_B, keySource: 'workspace', accountId: B });
    expect(JSON.stringify(a)).not.toContain(KEY_B);
    expect(JSON.stringify(b)).not.toContain(PLATFORM_KEY);
    // A tenant-scoped client asking for the other workspace is refused.
    await expect(resolveAiRuntime(dbFor(A), B)).rejects.toThrow(/Cross-tenant/);
    await expect(resolveAiRuntime(dbFor(B), A)).rejects.toThrow(/Cross-tenant/);
  });

  it('managed needs the plan: a plan without the AI assistant gets nothing, never the workspace key', async () => {
    const noAi = `${plan}_noai`;
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'No AI','{"ai_assistant":false}','{}')`, [noAi]);
    await owner.query('UPDATE account_subscriptions SET plan_id=$2 WHERE account_id=$1', [A, noAi]);
    try {
      expect(await resolveAiRuntime(dbFor(A), A)).toBeNull();
    } finally {
      await owner.query('UPDATE account_subscriptions SET plan_id=$2 WHERE account_id=$1', [A, plan]);
      await owner.query('DELETE FROM plans WHERE id=$1', [noAi]);
    }
  });

  it('credits are held once per inbound on the platform key; the own key costs none but counts its tokens', async () => {
    const inbound = `inbound:${randomUUID()}`;
    for (let i = 0; i < 2; i++) {
      const r = await reserveAi(A, inbound, { site: 'auto_reply', tokens: 500, keySource: 'platform' });
      await settleAi(r, { tokens: 120, log: log('anthropic') });
    }
    expect(await counter(A, 'ai_credit_quarters')).toBe(4);
    expect(await counter(A, 'ai_tokens')).toBe(120);
    expect(await keySources(A)).toEqual(['platform']);

    const own = await reserveAi(B, `inbound:${randomUUID()}`, { site: 'auto_reply', tokens: 500, keySource: 'workspace' });
    await settleAi(own, { tokens: 120, log: log('openai') });
    expect(await counter(B, 'ai_credit_quarters')).toBe(0);
    expect(await counter(B, 'ai_tokens')).toBe(120);
    expect(await keySources(B)).toEqual(['workspace']);
  });

  it('a failed Bodhinox AI call leaves one alert row per workspace, day and reason, with no content', async () => {
    const error = new AiError('Anthropic: credit balance too low — "please refund order 12345"', { code: 'provider_error' });
    await recordPlatformChatFailure(A, error);
    await recordPlatformChatFailure(A, error);
    await recordPlatformChatFailure(A, new AiError('refused', { code: 'invalid_key', status: 401 }));
    const { rows } = await owner.query<{ code: string; failures: number }>(
      'SELECT code, failures FROM platform_ai_chat_failures WHERE account_id=$1 ORDER BY code', [A]);
    expect(rows).toEqual([{ code: 'invalid_key', failures: 1 }, { code: 'provider_error', failures: 2 }]);
    const listed = (await listPlatformChatFailures()).filter((r) => r.accountId === A);
    expect(listed.map((r) => [r.workspaceName, r.code, r.failures]).sort()).toEqual([['Managed A', 'invalid_key', 1], ['Managed A', 'provider_error', 2]]);
    expect(JSON.stringify(listed)).not.toContain('12345');
  });

  it('the app role reads neither the platform key nor the alerts, and cannot call their functions', async () => {
    const app = getPrisma();
    await expect(app.$queryRaw`SELECT api_key FROM platform_ai_settings`).rejects.toThrow(/permission denied/);
    await expect(app.$queryRaw`SELECT * FROM platform_ai_runtime('chat')`).rejects.toThrow(/permission denied/);
    await expect(app.$queryRaw`SELECT * FROM platform_ai_chat_failures`).rejects.toThrow(/permission denied/);
    await expect(app.$executeRaw`SELECT platform_ai_chat_failure_record(${A}::uuid, 'invalid_key')`).rejects.toThrow(/permission denied/);
    await expect(app.$queryRaw`SELECT crm_platform_ai_chat_failures(7)`).rejects.toThrow(/permission denied/);
    // The worker may record an alert but not list them (that is the console's).
    await expect(getWorkerPrisma().$queryRaw`SELECT crm_platform_ai_chat_failures(7)`).rejects.toThrow(/permission denied/);
    await expect(getWorkerPrisma().$queryRaw`SELECT * FROM platform_ai_chat_failures`).rejects.toThrow(/permission denied/);
  });
});
