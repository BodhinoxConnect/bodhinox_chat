/// <reference types="vite/client" />
// AI help for templates (v3.1-e) on a real PostgreSQL: the route runs with the real session, membership,
// CSRF and budget code. One request is charged one quarter credit, also when its answer is refused, only
// to the caller's workspace, and no template is saved. The model and the AI key are stubbed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ generateReply: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/ai/generate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/generate')>()), generateReply: mocks.generateReply,
}));
vi.mock('@/lib/ai/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/config')>()),
  loadAiConfig: vi.fn(async () => ({ provider: 'openai', model: 'test-model', systemPrompt: null, keySource: 'platform' })),
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { POST } from './route';

const URL_PATH = '/api/whatsapp/templates/ai-tools';
const BODY = { tool: 'rewrite', action: 'shorter', text: 'Hi {{1}}, your order {{2}} is ready today', language: 'en_US', kind: 'standard' };
const PLAN = 'test_tpl_ai_tools';
const reply = (text: string) => ({ text: JSON.stringify({ text }), handoff: false, usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 } });

describe.skipIf(!fixtureDatabaseUrls())('AI help for templates (real database)', () => {
  let pair: TenantPair;
  const ids = () => [pair.a.accountId, pair.b.accountId];

  /** What one workspace was charged and logged, and how many templates it has. */
  async function books(accountId: string) {
    const one = async (sql: string) => (await fixtureOwnerPool().query(sql, [accountId])).rows[0];
    const { events } = await one("SELECT count(*)::int AS events FROM usage_events WHERE account_id=$1 AND metric='ai_credit_quarters'");
    const { quarters } = await one("SELECT COALESCE(sum(value),0)::int AS quarters FROM usage_counters WHERE account_id=$1 AND metric='ai_credit_quarters'");
    const { logs } = await one("SELECT count(*) FILTER (WHERE mode='draft')::int AS logs FROM ai_usage_log WHERE account_id=$1");
    const { templates } = await one('SELECT count(*)::int AS templates FROM message_templates WHERE account_id=$1');
    return { events, quarters, logs, templates };
  }
  const NOTHING = { events: 0, quarters: 0, logs: 0, templates: 0 };
  const CHARGED_ONCE = { events: 1, quarters: 1, logs: 1, templates: 0 };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'tplaitools' });
    const pool = fixtureOwnerPool();
    await pool.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Template AI','{"ai_assistant":true}','{}') ON CONFLICT (id) DO NOTHING`, [PLAN]);
    await pool.query('DELETE FROM account_subscriptions WHERE account_id = ANY($1::uuid[])', [ids()]);
    await pool.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$3,'active'),($2,$3,'active')", [...ids(), PLAN]);
  }, 120000);

  beforeEach(async () => {
    vi.stubEnv('TEMPLATE_AI_TOOLS_ENABLED', 'true');
    mocks.generateReply.mockReset().mockResolvedValue(reply('Hi {{1}}, order {{2}} is ready'));
    for (const table of ['usage_events', 'usage_counters', 'ai_usage_log', 'message_templates']) {
      await fixtureOwnerPool().query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids()]);
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants(ids());
    await fixtureOwnerPool().query('DELETE FROM plans WHERE id=$1', [PLAN]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('charges a rewrite a quarter credit once, to the caller only, and saves nothing', async () => {
    const res = await callRoute(POST, await signedRequest(pair.a.users.admin, 'POST', URL_PATH, BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'Hi {{1}}, order {{2}} is ready' });
    expect(await books(pair.a.accountId)).toEqual(CHARGED_ONCE);
    expect(await books(pair.b.accountId)).toEqual(NOTHING);
  }, 60000);

  it('charges a refused rewrite once, not twice', async () => {
    mocks.generateReply.mockResolvedValue(reply('Hi {{1}}, it is ready'));
    const res = await callRoute(POST, await signedRequest(pair.a.users.admin, 'POST', URL_PATH, BODY));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe('variables_changed');
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    expect(await books(pair.a.accountId)).toEqual(CHARGED_ONCE);
  }, 60000);

  it('refuses an agent, a request without the CSRF proof, and every call with the switch off, all free', async () => {
    const agent = await callRoute(POST, await signedRequest(pair.a.users.agent, 'POST', URL_PATH, BODY));
    expect(agent.status).toBe(403);
    const forged = await callRoute(POST, await signedRequest(pair.a.users.admin, 'POST', URL_PATH, BODY, { omitCsrf: true }));
    expect([401, 403]).toContain(forged.status);
    vi.stubEnv('TEMPLATE_AI_TOOLS_ENABLED', '');
    const off = await callRoute(POST, await signedRequest(pair.a.users.admin, 'POST', URL_PATH, BODY));
    expect(off.status).toBe(404);
    expect(mocks.generateReply).not.toHaveBeenCalled();
    expect(await books(pair.a.accountId)).toEqual(NOTHING);
  }, 60000);
});
