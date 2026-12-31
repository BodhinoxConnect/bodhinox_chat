// GET /api/account/mobile-config through the real session, membership and row rules: one workspace's
// plan, AI setup and restrictions never show in another's answer, and no key is ever in it.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

describe.skipIf(!fixtureDatabaseUrls())('GET /api/account/mobile-config on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const plan = `mobile_${randomUUID().slice(0, 8)}`;

  async function read(user: FixtureUser) {
    const { GET } = await import('./route');
    const response = await callRoute(GET, await signedRequest(user, 'GET', '/api/account/mobile-config'));
    const text = await response.text();
    return { response, text, features: JSON.parse(text).features as Record<string, boolean> };
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'mobile-config' });
    const owner = fixtureOwnerPool();
    // Both: their own AI key, summaries on. A: a plan without campaigns, ads or AI. B: no subscription (everything).
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Mobile test','{}','{}')`, [plan]);
    await owner.query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [pair.a.accountId, plan]);
    for (const { accountId } of [pair.a, pair.b]) {
      await owner.query("UPDATE ai_configs SET api_key='stored-key-placeholder', is_active=true WHERE account_id=$1", [accountId]);
      await owner.query(`INSERT INTO ai_workspace_settings(account_id,summaries_enabled) VALUES($1,true)
        ON CONFLICT (account_id) DO UPDATE SET summaries_enabled=true`, [accountId]);
    }
  }, 120_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await fixtureOwnerPool().query('DELETE FROM plans WHERE id=$1', [plan]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('keeps each workspace\'s plan and AI setup to itself, and never shows a key', async () => {
    vi.stubEnv('AI_MEMBER_IMAGES_ENABLED', 'true');
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'storage-test');
    const a = await read(pair.a.users.owner), b = await read(pair.b.users.owner);
    expect(a.response.status).toBe(200);
    expect(a.response.headers.get('cache-control')).toBe('private, no-store');
    expect(a.features).toMatchObject({ campaigns: true, ai_agent: true, ai_assist: false, create_image: false, templates: true });
    expect(b.features).toMatchObject({ campaigns: true, ai_agent: true, ai_assist: true, create_image: true, templates: true });
    for (const { text } of [a, b]) expect(text).not.toMatch(/placeholder|_ENABLED|openai/);

    // The AI setup is per workspace too: B's turned off, A's still on once its plan allows it.
    const owner = fixtureOwnerPool();
    await owner.query('UPDATE ai_configs SET is_active=false WHERE account_id=$1', [pair.b.accountId]);
    await owner.query('DELETE FROM account_subscriptions WHERE account_id=$1', [pair.a.accountId]);
    try {
      expect((await read(pair.a.users.owner)).features.ai_assist).toBe(true);
      expect((await read(pair.b.users.owner)).features.ai_assist).toBe(false);
    } finally {
      await owner.query('UPDATE ai_configs SET is_active=true WHERE account_id=$1', [pair.b.accountId]);
    }
  });

  it('reads the role and its restrictions from the live membership', async () => {
    expect((await read(pair.b.users.agent)).features).toMatchObject({ ai_assist: true, needs_review: false });
    await fixtureOwnerPool().query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','ai.assist')", [pair.b.accountId]);
    expect((await read(pair.b.users.agent)).features).toMatchObject({ ai_assist: false, needs_review: false, import_contacts: true });
    expect((await read(pair.b.users.admin)).features).toMatchObject({ ai_assist: true, needs_review: true });
    expect((await read(pair.b.users.viewer)).features).toMatchObject({ import_contacts: false, team: true });
  });

  it('refuses a removed member\'s session that worked before', async () => {
    const { GET } = await import('./route');
    const { clearSessionCacheForTests } = await import('@/lib/auth/session-cache');
    const member = pair.a.users.viewer;
    expect((await read(member)).response.status).toBe(200);
    await fixtureOwnerPool().query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, member.userId]);
    clearSessionCacheForTests(); // The removal route drops the cached session itself; elsewhere it lives 5 seconds.
    const response = await callRoute(GET, await signedRequest(member, 'GET', '/api/account/mobile-config'));
    expect(response.status).toBe(401);
    expect(await response.json()).not.toHaveProperty('features');
  });

  it('answers 401 without a session', async () => {
    const { GET } = await import('./route');
    expect((await callRoute(GET, new Request('https://crm.tenancy.test/api/account/mobile-config'))).status).toBe(401);
  });
});
