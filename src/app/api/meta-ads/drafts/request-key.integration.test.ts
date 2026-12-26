// clientRequestId on POST /api/meta-ads/drafts through the real session, limits and database: a repeated create,
// duplicate or variant answers with the first ad and never records or queues a second one. Meta is never called.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomInt, randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const AD_ACCOUNT = '555';
const HASH = 'abcdef0123456789abcdef0123456789';
const HOUR = { limit: 20, windowMs: 60 * 60_000 };
const create = (over: Record<string, unknown> = {}) => ({
  action: 'create', adAccountId: AD_ACCOUNT, kind: 'whatsapp', name: 'Diwali', dailyBudgetMinor: 50000, countries: ['IN'],
  primaryText: 'Chat with us', imageHash: HASH, ...over,
});

describe.skipIf(!fixtureDatabaseUrls())('clientRequestId on /api/meta-ads/drafts on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const owner = () => fixtureOwnerPool();

  async function send(user: FixtureUser, body: Record<string, unknown>) {
    const { POST } = await import('./route');
    const response = await callRoute(POST, await signedRequest(user, 'POST', '/api/meta-ads/drafts', body));
    return { status: response.status, json: await response.json() };
  }
  /** The workspace's drafts and ad jobs. */
  const made = async (accountId: string) => (await owner().query<{ drafts: number; jobs: number }>(`SELECT
    (SELECT count(*)::int FROM meta_ad_drafts WHERE account_id=$1) AS drafts,
    (SELECT count(*)::int FROM jobs WHERE tenant_id=$1 AND type='meta.ad_create') AS jobs`, [accountId])).rows[0];
  const freshLimits = () => owner().query('DELETE FROM auth_rate_limits');
  const ads = async (accountId: string) => (await made(accountId)).drafts;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'ad-key' });
    for (const { accountId, users } of [pair.a, pair.b]) {
      const { rows: [conn] } = await owner().query(`INSERT INTO meta_ad_connections(account_id,connected_by,status,page_id,scopes)
        VALUES($1,$2,'active',$3,$4) RETURNING id`, [accountId, users.admin.userId, String(randomInt(1e9, 2e9)), ['ads_management', 'pages_manage_ads']]);
      await owner().query("INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,currency) VALUES($1,$2,$3,'INR')", [accountId, conn.id, AD_ACCOUNT]);
    }
    for (const [key, value] of Object.entries({
      META_ADS_ENABLED: 'true', META_ADS_MANAGE_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '2',
    })) vi.stubEnv(key, value);
  }, 120_000);
  afterEach(freshLimits);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) {
      await owner().query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('two requests with one id at once make one ad and one job', async () => {
    const { accountId, users } = pair.a, before = await made(accountId);
    const body = create({ clientRequestId: randomUUID() });
    // Hold the connection row until both requests wait for it, so both have passed the first look for the id.
    const holder = await owner().connect();
    let answers;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM meta_ad_connections WHERE account_id=$1 FOR UPDATE', [accountId]);
      const both = Promise.all([send(users.admin, body), send(users.admin, body)]);
      await vi.waitFor(async () => {
        const { rows } = await owner().query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%meta_ad_connections%'");
        expect(rows[0].n).toBe(2);
      }, { timeout: 20_000, interval: 50 });
      await holder.query('COMMIT');
      answers = await both;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(answers.map((a) => a.status).sort()).toEqual([200, 202]);
    expect(answers[0].json.draft.id).toBe(answers[1].json.draft.id);
    expect(await made(accountId)).toEqual({ drafts: before.drafts + 1, jobs: before.jobs + 1 });
  });

  it('answers a repeat with the first ad when the limits are used up or the connection has changed since', async () => {
    const { accountId, users } = pair.a;
    const body = create({ clientRequestId: randomUUID() });
    const first = await send(users.admin, body);
    expect(first.status).toBe(202);
    const before = await made(accountId);
    const repeat = async () => {
      expect(await send(users.admin, body)).toEqual({ status: 200, json: first.json });
    };

    for (let i = 0; i < HOUR.limit; i++) await checkRateLimit(`metaAdsCreate:${accountId}`, HOUR);
    expect((await send(users.admin, create({ clientRequestId: randomUUID() }))).status).toBe(429);
    await repeat();
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) await checkRateLimit(`metaAdsDrafts:${users.admin.userId}`, RATE_LIMITS.adminAction);
    await repeat();
    await freshLimits();
    await owner().query("UPDATE meta_ad_connections SET status='token_invalid' WHERE account_id=$1", [accountId]);
    try {
      expect((await send(users.admin, create({ clientRequestId: randomUUID() }))).status).toBe(409);
      await repeat();
    } finally {
      await owner().query("UPDATE meta_ad_connections SET status='active' WHERE account_id=$1", [accountId]);
    }
    expect(await made(accountId)).toEqual(before);
  });

  it('refuses a used id with another body or action; the order of the fields does not matter', async () => {
    const { accountId, users } = pair.a, clientRequestId = randomUUID();
    const first = await send(users.admin, create({ clientRequestId }));
    const before = await made(accountId);
    for (const body of [create({ clientRequestId, dailyBudgetMinor: 60000 }), create({ clientRequestId, publish: true }),
      { action: 'duplicate', id: first.json.draft.id, clientRequestId }]) {
      expect(await send(users.admin, body)).toMatchObject({ status: 409, json: { error: 'request_id_reused' } });
    }
    const reordered = Object.fromEntries(Object.entries(create({ clientRequestId: clientRequestId.toUpperCase() })).reverse());
    expect(await send(users.admin, reordered)).toEqual({ status: 200, json: first.json });
    expect(await made(accountId)).toEqual(before);
  });

  it('keeps ids per workspace, and answers a repeat to admins only', async () => {
    const body = create({ clientRequestId: randomUUID() });
    const a = await send(pair.a.users.admin, body);
    const inB = await ads(pair.b.accountId);
    const b = await send(pair.b.users.admin, body);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(b.json.draft.id).not.toBe(a.json.draft.id);
    expect(await ads(pair.b.accountId)).toBe(inB + 1);
    // Another body in B is compared with B's request, never with A's.
    expect((await send(pair.b.users.admin, body)).json.draft.id).toBe(b.json.draft.id);
    for (const user of [pair.a.users.agent, pair.a.users.viewer]) expect((await send(user, body)).status).toBe(403);
    expect((await send(pair.a.users.owner, body)).json.draft.id).toBe(a.json.draft.id);
  });

  it('judges a custom role by its level in ads, for a new id and for a repeat', async () => {
    const { accountId, users: { agent } } = pair.a;
    const { clearSessionCacheForTests } = await import('@/lib/auth/session-cache');
    const { rows: [{ id }] } = await owner().query("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Ad key test','admin') RETURNING id", [accountId]);
    const access = async (levels: Record<string, string>) => {
      await owner().query('UPDATE account_roles SET access=$2 WHERE id=$1', [id, levels]);
      clearSessionCacheForTests();
    };
    // The member's own row holds the standing role, here a viewer: the level in ads decides, not that one.
    await owner().query("UPDATE account_memberships SET custom_role_id=$3, role='viewer' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId, id]);
    try {
      const body = create({ clientRequestId: randomUUID() });
      await access({ ads: 'admin', chats: 'none' });
      const first = await send(agent, body);
      expect(first.status).toBe(202);
      expect(await send(agent, body)).toEqual({ status: 200, json: first.json });
      const before = await made(accountId);
      for (const levels of [{ ads: 'agent', chats: 'admin' }, { ads: 'none' }, {}] as Record<string, string>[]) {
        await access(levels);
        expect((await send(agent, body)).status, JSON.stringify(levels)).toBe(403);
        expect((await send(agent, create({ clientRequestId: randomUUID() }))).status, JSON.stringify(levels)).toBe(403);
      }
      expect(await made(accountId)).toEqual(before);
    } finally {
      await owner().query("UPDATE account_memberships SET custom_role_id=NULL, role='agent' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId]);
      await owner().query('DELETE FROM account_roles WHERE id=$1', [id]);
      clearSessionCacheForTests();
    }
  });

  it('holds for a duplicate and for an A/B variant', async () => {
    const { accountId, users } = pair.a;
    const source = (await send(users.admin, create({ name: `Source ${randomUUID().slice(0, 6)}` }))).json.draft.id;
    await owner().query("UPDATE meta_ad_drafts SET status='created', step='done', campaign_id='71', adset_id='72', creative_id='73', ad_id='74' WHERE id=$1", [source]);
    for (const [body, other] of [
      [{ action: 'duplicate', id: source }, { action: 'duplicate', id: randomUUID() }],
      [{ action: 'variant', sourceId: source, primaryText: 'B', imageHash: HASH }, { action: 'variant', sourceId: source, primaryText: 'C', imageHash: HASH }],
    ]) {
      const clientRequestId = randomUUID(), before = await made(accountId);
      const first = await send(users.admin, { ...body, clientRequestId });
      expect(first.status).toBe(202);
      expect(await send(users.admin, { ...body, clientRequestId })).toEqual({ status: 200, json: first.json });
      expect(await send(users.admin, { ...other, clientRequestId })).toMatchObject({ status: 409, json: { error: 'request_id_reused' } });
      expect(await made(accountId)).toEqual({ drafts: before.drafts + 1, jobs: before.jobs + 1 });
    }
  });

  it('a refused request uses up no id', async () => {
    const { users } = pair.a, clientRequestId = randomUUID();
    expect((await send(users.admin, create({ clientRequestId, adAccountId: '999' }))).status).toBe(400);
    expect((await send(users.admin, create({ clientRequestId }))).status).toBe(202);
  });

  it('without an id every request makes its own ad, as before', async () => {
    const { accountId, users } = pair.a, before = await made(accountId);
    const answers = [await send(users.admin, create()), await send(users.admin, create({ clientRequestId: null }))];
    expect(answers.map((a) => a.status)).toEqual([202, 202]);
    expect(answers[0].json.draft.id).not.toBe(answers[1].json.draft.id);
    expect(await made(accountId)).toEqual({ drafts: before.drafts + 2, jobs: before.jobs + 2 });
  });
});
