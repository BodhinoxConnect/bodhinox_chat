// Cost per qualified lead (backlog 314) on PostgreSQL, through the real route and session: people who came from the ad in the
// period and got a deal at any time after it, each once; nothing new while ADS_QUALIFIED_LEADS_ENABLED is off.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import type { ChatQualityRow } from './reports';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const seed = String(Date.now()).slice(-9);
const AD = { rupees: `61${seed}`, unpaid: `62${seed}`, dollars: `63${seed}`, midnight: `65${seed}`, account: `64${seed}` };
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
/** Ten minutes past midnight in Kolkata on day(ago), as days before now; in UTC it is still the day before. */
const pastMidnight = (ago: number) => (Date.now() - Date.parse(`${day(ago)}T00:10:00+05:30`)) / 86_400_000;

describe.skipIf(!fixtureDatabaseUrls())('qualified leads per ad on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;

  /** One person: the ads they came from and the deals opened for them, in days ago. */
  async function person(tenant: TenantFixture, clicks: [ad: string, ago: number][], deals: [ago: number, status?: string][]) {
    const { accountId } = tenant, user = tenant.users.owner.userId;
    const [{ id }] = await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Lead','+91' || (floor(random() * 9e9) + 1e9)::bigint) RETURNING id", [accountId, user]);
    const [chat] = await q("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id", [accountId, user, id]);
    // Every second click has lost its chat, so one person is in two groups of the query.
    for (const [i, [ad, ago]] of clicks.entries())
      await q(`INSERT INTO ad_referrals(account_id,contact_id,conversation_id,wa_message_id,source_id,source_type,created_at)
        VALUES($1,$2,$3,$4,$5,'ad', now() - $6 * interval '1 day')`, [accountId, id, i % 2 ? null : chat.id, `wamid.${randomUUID()}`, ad, ago]);
    for (const [ago, status = 'open'] of deals)
      await q(`WITH p AS (INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales') RETURNING id),
          s AS (INSERT INTO pipeline_stages(account_id,pipeline_id,name) SELECT $1, id, 'New' FROM p RETURNING id, pipeline_id)
        INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,status,created_at)
          SELECT $1, $2, pipeline_id, id, $3, 'Order', $4, now() - $5 * interval '1 day' FROM s`, [accountId, user, id, status, ago]);
  }
  async function spend(tenant: TenantFixture, ad: string, amount: number, currency: string) {
    await q(`WITH c AS (INSERT INTO meta_ad_connections(account_id,connected_by,status) VALUES($1,$2,'disconnected') RETURNING id)
      INSERT INTO meta_ad_insights(account_id,connection_id,ad_account_id,level,object_id,name,day,spend,currency)
        SELECT $1, c.id, $3, 'ad', $4, 'Ad', d::date, $5, $6 FROM c, unnest($7::text[]) d`,
    [tenant.accountId, tenant.users.owner.userId, AD.account, ad, amount, currency, [day(38), day(35)]]);
  }
  async function quality(user: FixtureUser): Promise<Record<string, ChatQualityRow>> {
    const { GET } = await import('@/app/api/meta-ads/quality/route');
    const request = await signedRequest(user, 'GET', `/api/meta-ads/quality?from=${day(40)}&to=${day(30)}`);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute(GET as never, request, {});
    expect(response.status).toBe(200);
    return Object.fromEntries((await response.json()).rows.map((r: ChatQualityRow) => [r.adId, r]));
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'qualified-leads' });
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone", [pair.a.accountId]);
    await spend(pair.a, AD.rupees, 100, 'INR');
    await spend(pair.a, AD.dollars, 30, 'USD');
    await person(pair.a, [[AD.rupees, 36], [AD.rupees, 34], [AD.unpaid, 34]], [[33], [32, 'won']]); // two ads, two clicks, two deals
    await person(pair.a, [[AD.rupees, 36]], [[1, 'lost']]); // the deal came long after the period and was lost
    await person(pair.a, [[AD.rupees, 36], [AD.dollars, 36]], [[37]]); // the deal was there before the click
    await person(pair.a, [[AD.rupees, 45]], [[35]]); // clicked before the period
    for (const ago of [40, 40, 29]) await person(pair.a, [[AD.midnight, pastMidnight(ago)]], [[20]]); // the first minutes of the period, twice, and of the day after it
    await person(pair.b, [[AD.rupees, 36]], [[35]]); // another workspace, the same ad id
  }, 120_000);
  beforeEach(() => {
    for (const [key, value] of Object.entries({ META_ADS_ENABLED: 'true', META_APP_ID: '1234', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '5678',
      ADS_QUALIFIED_LEADS_ENABLED: 'true' })) vi.stubEnv(key, value);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('counts each person once, only for a deal after the click, and keeps spend and currency per ad', async () => {
    const rows = await quality(pair.a.users.owner);
    expect(rows[AD.rupees]).toMatchObject({ spend: 200, currency: 'INR', chats: 4, deals: 3, won: 1, qualified: 2 });
    expect(rows[AD.unpaid]).toMatchObject({ spend: 0, currency: null, deals: 2, qualified: 1 });
    expect(rows[AD.dollars]).toMatchObject({ spend: 60, currency: 'USD', deals: 0, qualified: 0 });
  });

  it('takes the days of the period in the workspace time zone', async () => {
    expect((await quality(pair.a.users.owner))[AD.midnight]).toMatchObject({ chats: 2, deals: 2, qualified: 2 });
  });

  it('never counts people of another workspace', async () => {
    const rows = await quality(pair.b.users.owner);
    expect(Object.keys(rows)).toEqual([AD.rupees]);
    expect(rows[AD.rupees]).toMatchObject({ spend: 0, chats: 1, deals: 1, qualified: 1 });
  });

  it('gives deal figures only with the area Deals, with the switch on and off', async () => {
    const { accountId, users } = pair.a;
    const all = await quality(users.owner);
    expect(await quality(users.agent)).toEqual(all);
    expect(await quality(users.viewer)).toEqual(all);
    async function give(access: object) {
      const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access)
        VALUES(${accountId}::uuid,${`Role ${randomUUID().slice(0, 8)}`},'viewer',${JSON.stringify(access)}::jsonb) RETURNING id::text AS id`;
      await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role='viewer',custom_role_id=${role.id}::uuid WHERE account_id=${accountId}::uuid AND user_id=${users.viewer.userId}::uuid`;
      clearSessionCacheForTests();
    }
    await give({ deals: 'viewer' });
    expect(await quality(users.viewer)).toEqual(all);
    await give({ deals: 'none' });
    for (const value of ['true', '']) {
      vi.stubEnv('ADS_QUALIFIED_LEADS_ENABLED', value);
      const rows = await quality(users.viewer);
      expect(Object.keys(rows).sort()).toEqual(Object.keys(all).sort());
      for (const { adId, name, currency, spend: spent, chats, replied } of Object.values(all))
        expect(rows[adId]).toStrictEqual({ adId, name, currency, spend: spent, chats, replied });
    }
  });

  it('adds nothing unless the switch is exactly true, and changes no other figure', async () => {
    const on = await quality(pair.a.users.owner);
    for (const value of ['', 'false', 'TRUE', ' true ', '1']) {
      vi.stubEnv('ADS_QUALIFIED_LEADS_ENABLED', value);
      const off = await quality(pair.a.users.owner);
      for (const [ad, { qualified, ...present }] of Object.entries(on)) {
        expect(qualified).toBeTypeOf('number');
        expect(off[ad]).toStrictEqual(present);
      }
    }
  });
});
