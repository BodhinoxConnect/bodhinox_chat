import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-f on PostgreSQL: claim, proof, activation by staff, resolving both ways, removal; who may write what; the routes; and the
// links that start with the address. DNS is a fake resolver; nothing leaves this machine.
const auth = vi.hoisted(() => ({ member: null as null | { accountId: string; userId: string; role: string }, platform: vi.fn() }));
const RANK = { viewer: 0, agent: 1, admin: 2, owner: 3 } as Record<string, number>;
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async (min: string) => {
    const { ForbiddenError, UnauthorizedError } = await import('@/lib/auth/errors');
    if (!auth.member) throw new UnauthorizedError();
    if (RANK[auth.member.role] < RANK[min]) throw new ForbiddenError();
    return auth.member;
  },
}));
vi.mock('@/lib/platform/auth', async (original) => ({ ...(await original<typeof import('@/lib/platform/auth')>()), requirePlatformAdmin: auth.platform }));
vi.mock('@/lib/commerce/shop-cache', async (original) => ({ ...(await original<typeof import('@/lib/commerce/shop-cache')>()), revalidateShop: vi.fn() }));

import { ForbiddenError } from '@/lib/auth/errors';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { platformShopDomains, platformShopDomainSet } from '@/lib/platform/db';
import { GET as getDomain, POST as claimRoute, DELETE as removeRoute } from '@/app/api/commerce/shop-domain/route';
import { POST as checkRoute } from '@/app/api/commerce/shop-domain/check/route';
import { GET as platformList } from '@/app/api/platform/shop-domains/route';
import { POST as platformAct } from '@/app/api/platform/shop-domains/[id]/route';
import { GET as viewSession } from '@/app/api/public/shop/[token]/route';
import { PUT as putCart } from '@/app/api/public/shop/[token]/cart/route';
import { getLinkPage } from './link-page';
import { orderTrackingUrlTx } from './order-tracking-link';
import { listReferralCodes } from './referrals';
import { shopBaseUrlTx, shopLinker } from './shop-base-url';
import { clearShopDomainCacheForTests, domainShop, handleDomain } from './shop-domain-lookup';
import { shopDomainOrigin } from './shop-domain-config';
import { getShopSite, parseShopSiteInput, saveShopSite } from './shop-site';
import { claimShopDomain, getShopDomain, handleShopDomainVerifyJob, removeShopDomain, scheduleShopDomainChecks, type ResolveTxt } from './shop-domains';
import { issueSessionTx } from './storefront';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
const ORIGIN = new URL(process.env.APP_URL).origin;

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
const tag = account.slice(0, 8), handle = `dom-${tag}`, otherHandle = `dom-${other.slice(0, 8)}`;
const HOST = `shop.brand-${tag}.com`, STAFF = `ops-${tag}@bodhinox.test`;
const asAdmin: TenantContext & { userId: string } = { accountId: account, userId: admin, role: 'admin' };
const asOther: TenantContext & { userId: string } = { accountId: other, userId: owner, role: 'owner' };
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const app = <T,>(ctx: TenantContext, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(ctx, fn, getPrisma());
const work = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const rowOf = async (accountId = account) => (await q<{ id: string; status: string; token: string; check_error: string | null }>(
  'SELECT id, status, token, check_error FROM shop_domains WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1', [accountId]))[0];
/** Our record is in the DNS. */
const found = async (accountId = account): Promise<ResolveTxt> => { const { token } = await rowOf(accountId); return async () => [[`bodhinox-verify=${token}`]]; };
const prove = async (accountId = account) =>
  handleShopDomainVerifyJob(accountId, { domainId: (await rowOf(accountId)).id, attempt: 0, manual: true }, await found(accountId));
const noRecord: ResolveTxt = async () => { throw Object.assign(new Error('dns'), { code: 'ENOTFOUND' }); };
const noAnswer: ResolveTxt = async () => { throw Object.assign(new Error('dns'), { code: 'ETIMEOUT' }); };
/** One daily (or second) check of the workspace's address. */
const recheck = async (resolve: ResolveTxt, accountId = account) =>
  handleShopDomainVerifyJob(accountId, { domainId: (await rowOf(accountId)).id, attempt: 0, manual: true }, resolve);
/** As if the first miss was six hours ago. */
const later = () => q("UPDATE shop_domains SET missed_at=missed_at - interval '6 hours' WHERE account_id=$1", [account]);
const act = async (action: 'records' | 'activate' | 'deactivate' | 'release' | 'purge', over: object = {}, accountId = account) =>
  platformShopDomainSet({ id: (await rowOf(accountId)).id, adminEmail: STAFF, action, ...over });
/** Claimed, proven and switched on. */
async function live() {
  await claimShopDomain(asAdmin, HOST);
  expect(await prove()).toBe('verified');
  await act('records', { cnameTarget: 'Abc1.up.railway.app.', txtName: '_railway-verify.shop', txtValue: 'railway-verify=1' });
  await act('activate');
  clearShopDomainCacheForTests();
}
const json = (method: string, body?: unknown) => new Request(`${ORIGIN}/api/x`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const jobs = () => q<{ dedupe_key: string; payload: object }>("SELECT dedupe_key, payload FROM jobs WHERE tenant_id=$1 AND type='shop.domain_verify' ORDER BY created_at", [account]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !platformUrl)('a shop’s own web address on PostgreSQL (v1.4-f)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Domain', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent]]);
    for (const [id, shop] of [[account, handle], [other, otherHandle]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Domain shop',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [id]);
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [id, shop]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
  });

  beforeEach(async () => {
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    auth.member = null;
    auth.platform.mockReset().mockResolvedValue({ email: STAFF, userId: owner });
    clearShopDomainCacheForTests();
    await q('DELETE FROM shop_domains WHERE account_id=ANY($1::uuid[])', [[account, other]]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=ANY($1::uuid[])', [[account, other]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('goes from claim to proof to active, resolves both ways, and stops when the shop closes or the address is taken off', async () => {
    const claimed = await claimShopDomain(asAdmin, `https://${HOST.toUpperCase()}/`);
    expect(claimed).toMatchObject({ shopSaved: true, domain: { hostname: HOST, status: 'pending', checkError: null, url: null } });
    const { token } = await rowOf();
    expect(claimed.domain!.records).toEqual([{ purpose: 'ownership', type: 'TXT', name: `_bodhinox-shop.${HOST}`, value: `bodhinox-verify=${token}` }]);
    expect(await domainShop(HOST)).toBeNull();

    expect(await prove()).toBe('verified');
    clearShopDomainCacheForTests();
    expect(await domainShop(HOST)).toBeNull();
    // Staff: the records first, then the switch.
    await expect(act('activate')).rejects.toMatchObject({ message: expect.stringContaining('invalid_shop_domain_records') });
    await expect(act('records', { cnameTarget: 'not a host' })).rejects.toBeTruthy();
    await expect(act('records', { cnameTarget: 'a.up.railway.app', txtName: 'x' })).rejects.toBeTruthy();
    await act('records', { cnameTarget: 'Abc1.up.railway.app.', txtName: '_railway-verify.shop', txtValue: 'railway-verify=1' });
    expect((await getShopDomain(asAdmin)).domain!.records.slice(1)).toEqual([{ purpose: 'routing', type: 'CNAME', name: HOST, value: 'abc1.up.railway.app' },
      { purpose: 'hosting', type: 'TXT', name: '_railway-verify.shop', value: 'railway-verify=1' }]);
    expect(await act('activate')).toEqual({ accountId: account, hostname: HOST, handle, status: 'active' });
    expect((await getShopDomain(asAdmin)).domain).toMatchObject({ status: 'active', url: shopDomainOrigin(HOST) });
    clearShopDomainCacheForTests();
    expect([await domainShop(HOST), await handleDomain(handle), await handleDomain(otherHandle)]).toEqual([{ accountId: account, handle }, HOST, null]);

    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
    clearShopDomainCacheForTests();
    expect([await domainShop(HOST), await handleDomain(handle)]).toEqual([null, null]);
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    clearShopDomainCacheForTests();
    expect(await domainShop(HOST)).not.toBeNull();

    // Taking it off needs no cache reset here: this process forgets it at once.
    await removeShopDomain(asAdmin);
    expect([await domainShop(HOST), await handleDomain(handle)]).toEqual([null, null]);
    expect((await getShopDomain(asAdmin)).domain).toBeNull();
    expect((await platformShopDomains()).find((r) => r.accountId === account)).toMatchObject({ status: 'removing', hostname: HOST, liveElsewhere: false, accountName: 'Domain shop' });
    await expect(act('activate')).rejects.toBeTruthy();
    expect((await act('purge')).status).toBe('purged');
    expect(await rowOf()).toBeUndefined();

    const platform = await q<{ action: string; detail: object }>('SELECT action, detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at', [STAFF]);
    expect(platform.map((r) => r.action)).toEqual(['shop_domain.records', 'shop_domain.activate', 'shop_domain.purge']);
    expect(JSON.stringify(platform)).not.toContain(token);
    const trail = await q<{ action: string }>("SELECT action FROM audit_logs WHERE account_id=$1 AND action LIKE '%shop_domain%' ORDER BY created_at", [account]);
    expect(trail.map((r) => r.action)).toEqual(['commerce.shop_domain_claimed', 'shop_domain.activate', 'commerce.shop_domain_removed', 'shop_domain.purge']);
  });

  it('lets staff switch an address off with a reason', async () => {
    await live();
    await expect(act('deactivate', { reason: 'short' })).rejects.toMatchObject({ message: expect.stringContaining('reason_required') });
    expect((await act('deactivate', { reason: 'Certificate problem, seller told' })).status).toBe('verified');
    clearShopDomainCacheForTests();
    expect(await domainShop(HOST)).toBeNull();
    await expect(act('purge')).rejects.toMatchObject({ message: expect.stringContaining('shop_domain_state') });
  });

  it('belongs to whoever proves it first; a claim alone blocks nobody', async () => {
    await claimShopDomain(asAdmin, HOST);
    await claimShopDomain(asOther, HOST);
    expect(await prove(other)).toBe('verified');
    expect(await prove()).toBe('taken');
    expect(await rowOf()).toMatchObject({ status: 'pending', check_error: 'taken' });
    await removeShopDomain(asAdmin);
    expect(await rowOf()).toBeUndefined();
    await expect(claimShopDomain(asAdmin, HOST)).rejects.toMatchObject({ code: 'domain_taken' });
    // One address at a time, and none without a shop address rule being met.
    await expect(claimShopDomain(asOther, `two.brand-${tag}.com`)).rejects.toMatchObject({ code: 'domain_exists' });
    await expect(claimShopDomain(asAdmin, `brand-${tag}.com`)).rejects.toMatchObject({ code: 'domain_needs_subdomain' });
    await expect(claimShopDomain(asAdmin, '10.0.0.1')).rejects.toMatchObject({ code: 'invalid_domain' });
    // The other shop took it off and a new owner proved it: staff see that the hosting entry is in use.
    await removeShopDomain(asOther);
    await claimShopDomain(asAdmin, HOST);
    expect(await prove()).toBe('verified');
    expect((await platformShopDomains()).find((r) => r.accountId === other)).toMatchObject({ status: 'removing', liveElsewhere: true });
  });

  it('lets staff release a proven address, so its new owner can prove it', async () => {
    await live();
    await expect(claimShopDomain(asOther, HOST)).rejects.toMatchObject({ code: 'domain_taken' });
    // Switched off is still taken; only a release frees it.
    await act('deactivate', { reason: 'Seller stopped paying us' });
    await expect(claimShopDomain(asOther, HOST)).rejects.toMatchObject({ code: 'domain_taken' });
    await expect(act('release', { reason: 'short' })).rejects.toMatchObject({ message: expect.stringContaining('reason_required') });
    await expect(act('release')).rejects.toMatchObject({ message: expect.stringContaining('reason_required') });
    const { id } = await rowOf();
    const release = () => platformAct(json('POST', { action: 'release', reason: 'The domain has a new owner' }), { params: Promise.resolve({ id }) });
    const released = await release();
    expect([released.status, await released.json()]).toEqual([200, { status: 'removing' }]);
    expect((await release()).status).toBe(409);
    expect((await getShopDomain(asAdmin)).domain).toBeNull();
    const [platform] = await q<{ reason: string; detail: object }>("SELECT reason, detail FROM platform_audit_log WHERE target_ref=$1 AND action='shop_domain.release'", [id]);
    expect(platform).toEqual({ reason: 'The domain has a new owner', detail: { hostname: HOST, from: 'verified', to: 'removing' } });
    expect(await q("SELECT 1 FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action='shop_domain.release'", [account, id])).toHaveLength(1);

    await claimShopDomain(asOther, HOST);
    expect(await prove(other)).toBe('verified');
    expect((await platformShopDomains()).find((r) => r.id === id)).toMatchObject({ status: 'removing', liveElsewhere: true });
    expect((await act('purge')).status).toBe('purged');

    // An address in use can be released in one step; it stops here at once.
    await act('records', { cnameTarget: 'a.up.railway.app' }, other);
    await act('activate', {}, other);
    clearShopDomainCacheForTests();
    expect(await domainShop(HOST)).not.toBeNull();
    const params = { params: Promise.resolve({ id: (await rowOf(other)).id }) };
    expect((await platformAct(json('POST', { action: 'release', reason: 'The domain has a new owner' }), params)).status).toBe(200);
    expect([await domainShop(HOST), (await rowOf(other)).status]).toEqual([null, 'removing']);
  });

  it('follows a new shop handle and a closed shop at once', async () => {
    await live();
    expect(await domainShop(HOST)).toEqual({ accountId: account, handle });
    expect(await handleDomain(handle)).toBe(HOST);
    const save = async (over: object) => {
      const { site } = await getShopSite(asAdmin);
      await saveShopSite(asAdmin, parseShopSiteInput({ expectedVersion: site.version, handle: site.handle, published: site.published,
        whatsappConfigId: site.whatsappConfigId, whatsappPhone: site.whatsappPhone, otpTemplateId: site.otpTemplateId, ...over }));
    };
    const renamed = `${handle}-new`;
    expect(await handleDomain(renamed)).toBeNull();
    await save({ handle: renamed });
    expect([await domainShop(HOST), await handleDomain(handle), await handleDomain(renamed)]).toEqual([{ accountId: account, handle: renamed }, null, HOST]);
    await save({ published: false });
    expect(await domainShop(HOST)).toBeNull();
    await save({ published: true, handle });
    expect([await domainShop(HOST), await handleDomain(renamed)]).toEqual([{ accountId: account, handle }, null]);
  });

  it('lets a workspace without the online store in its plan see and take off its address', async () => {
    await live();
    auth.member = asAdmin as never;
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"storefront":false}','{}','test','t@example.invalid')`, [account]);
    try {
      const seen = await getDomain();
      expect([seen.status, (await seen.json()).domain.hostname]).toEqual([200, HOST]);
      expect((await checkRoute()).status).toBe(402);
      expect((await removeRoute()).status).toBe(200);
      expect((await getDomain()).status).toBe(402);
      expect((await claimRoute(json('POST', { hostname: HOST }))).status).toBe(402);
    } finally {
      await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [account]);
    }
  });

  it('keeps another workspace out, and nobody but staff can activate', async () => {
    await claimShopDomain(asAdmin, HOST);
    const { id, token } = await rowOf();
    expect(await app(asOther, (tx) => tx.$queryRaw`SELECT id FROM shop_domains`)).toEqual([]);
    expect(await app(asOther, (tx) => tx.$executeRaw`UPDATE shop_domains SET status='removing' WHERE id=${id}::uuid`)).toBe(0);
    expect(await app(asOther, (tx) => tx.$executeRaw`DELETE FROM shop_domains WHERE id=${id}::uuid`)).toBe(0);
    await expect(app(asOther, (tx) => tx.$executeRaw`INSERT INTO shop_domains(account_id,hostname) VALUES(${account}::uuid,'x.brand.com')`)).rejects.toBeTruthy();
    expect(await handleShopDomainVerifyJob(other, { domainId: id, attempt: 0, manual: true }, async () => [[`bodhinox-verify=${token}`]])).toBe('gone');

    for (const status of ['verified', 'active'])
      await expect(app(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_domains SET status=${status} WHERE id=${id}::uuid`), status).rejects.toBeTruthy();
    await expect(app(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_domains SET hostname='x.brand.com' WHERE id=${id}::uuid`)).rejects.toBeTruthy();
    await expect(app(asAdmin, (tx) => tx.$executeRaw`INSERT INTO shop_domains(account_id,hostname,status) VALUES(${account}::uuid,'x.brand.com','active')`)).rejects.toBeTruthy();
    await expect(work(account, (tx) => tx.$executeRaw`UPDATE shop_domains SET status='active' WHERE id=${id}::uuid`)).rejects.toBeTruthy();
    const asAgent: TenantContext = { accountId: account, userId: agent, role: 'agent' };
    expect(await app(asAgent, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM shop_domains`)).toHaveLength(1);
    expect(await app(asAgent, (tx) => tx.$executeRaw`DELETE FROM shop_domains WHERE id=${id}::uuid`)).toBe(0);
    for (const run of [(tx: TenantTransaction) => tx.$queryRaw`SELECT * FROM crm_platform_shop_domains()`, (tx: TenantTransaction) => tx.$queryRaw`SELECT * FROM crm_platform_own_domains()`,
      (tx: TenantTransaction) => tx.$queryRaw`SELECT crm_platform_shop_domain_set(${id}::uuid,'a@b.c','activate',NULL,NULL,NULL,NULL)`]) {
      await expect(app(asAdmin, run)).rejects.toBeTruthy();
      await expect(work(account, run)).rejects.toBeTruthy();
    }
    expect(await rowOf()).toMatchObject({ status: 'pending' });
    expect(await q("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='shop_domains'")).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('answers the dashboard routes by role, queues one check per claim and nothing while off', async () => {
    const body = { hostname: HOST };
    auth.member = asAdmin as never;
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    for (const response of [await getDomain(), await claimRoute(json('POST', body)), await removeRoute(), await checkRoute(), await platformList(json('GET')),
      await platformAct(json('POST', { action: 'activate' }), { params: Promise.resolve({ id: randomUUID() }) })]) expect(response.status).toBe(404);
    expect(await jobs()).toEqual([]);
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');

    auth.member = { accountId: account, userId: agent, role: 'agent' };
    const seen = await getDomain();
    expect([seen.status, seen.headers.get('cache-control'), await seen.json()]).toEqual([200, 'no-store', { domain: null, shopSaved: true }]);
    for (const response of [await claimRoute(json('POST', body)), await removeRoute(), await checkRoute()]) expect(response.status).toBe(403);

    auth.member = asAdmin as never;
    expect((await checkRoute()).status).toBe(404);
    const bare = await claimRoute(json('POST', { hostname: `brand-${tag}.com` }));
    expect([bare.status, (await bare.json()).code]).toEqual([400, 'domain_needs_subdomain']);
    expect((await claimRoute(json('POST', body))).status).toBe(201);
    const again = await claimRoute(json('POST', body));
    expect([again.status, (await again.json()).code]).toEqual([409, 'domain_exists']);
    const { id } = await rowOf();
    expect(await jobs()).toEqual([{ dedupe_key: expect.stringContaining(`${id}:0`), payload: { domainId: id, attempt: 0, manual: false } }]);
    // "Check now" twice in a minute is one check (two if the minute turned over in between).
    expect([(await checkRoute()).status, (await checkRoute()).status]).toEqual([202, 202]);
    expect((await jobs()).length).toBeLessThanOrEqual(3);
    expect((await jobs()).length).toBeGreaterThanOrEqual(2);
    expect(await prove()).toBe('verified');
    expect((await checkRoute()).status).toBe(409);
    expect((await removeRoute()).status).toBe(200);
    expect((await removeRoute()).status).toBe(404);
  });

  it('answers the console routes only with the permission, a recent sign-in and the origin check', async () => {
    await claimShopDomain(asAdmin, HOST);
    const { id } = await rowOf();
    const listed = async () => (await (await platformList(json('GET'))).json()).domains.filter((d: { accountId: string }) => d.accountId === account);
    const post = (body: unknown, target = id) => platformAct(json('POST', body), { params: Promise.resolve({ id: target }) });
    // An unproven claim is not for staff.
    expect(await listed()).toEqual([]);
    await prove();
    expect(await listed()).toMatchObject([{ id, hostname: HOST, handle, status: 'verified' }]);
    expect(auth.platform).toHaveBeenLastCalledWith(expect.anything(), { permission: 'health' });

    expect((await post({ action: 'records', cnameTarget: 'a.up.railway.app' })).status).toBe(200);
    expect(auth.platform).toHaveBeenLastCalledWith(expect.anything(), { permission: 'health', mutation: true });
    for (const body of [null, {}, { action: 'verify' }, { action: 'activate', status: 'active' }, { action: 'deactivate' }]) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    expect((await post({ action: 'activate' }, 'not-an-id')).status).toBe(404);
    expect((await post({ action: 'activate' }, randomUUID())).status).toBe(404);
    expect((await post({ action: 'purge' })).status).toBe(409);
    auth.platform.mockRejectedValue(new ForbiddenError());
    expect((await post({ action: 'activate' })).status).toBe(403);
    expect((await platformList(json('GET'))).status).toBe(403);
    expect((await rowOf()).status).toBe('verified');
  });

  describe('when the TXT record of a proven address is gone', () => {
    it('stops an active address at the second definite miss, and lets its new owner prove it', async () => {
      await live();
      const { id, token } = await rowOf();
      expect(await domainShop(HOST)).not.toBeNull();
      expect(await handleDomain(handle)).toBe(HOST);
      // No answer proves nothing, however often.
      for (let i = 0; i < 3; i++) expect(await recheck(noAnswer)).toBe('dns_error');
      expect(await rowOf()).toMatchObject({ status: 'active', check_error: null });

      expect(await recheck(noRecord)).toBe('missed');
      expect((await getShopDomain(asAdmin)).domain).toMatchObject({ status: 'active', checkError: 'not_found', url: shopDomainOrigin(HOST) });
      const [confirm] = await q<{ hours: string; payload: object }>(
        "SELECT extract(epoch FROM run_at-now())/3600 AS hours, payload FROM jobs WHERE tenant_id=$1 AND dedupe_key LIKE '%:confirm:%'", [account]);
      expect(Number(confirm.hours)).toBeCloseTo(6, 1);
      expect(confirm.payload).toEqual({ domainId: id, attempt: 0, manual: true });
      // A repeat right away (a retried job) is no second check, and neither is an error hours later.
      expect(await recheck(noRecord)).toBe('missed');
      await later();
      expect(await recheck(noAnswer)).toBe('dns_error');
      expect((await rowOf()).status).toBe('active');
      expect(await domainShop(HOST)).not.toBeNull();

      expect(await recheck(async () => [['bodhinox-verify=somebody-else']])).toBe('stopped');
      // This process forgets it at once, without a cache reset.
      expect([await domainShop(HOST), await handleDomain(handle)]).toEqual([null, null]);
      expect(await work(account, (tx) => shopBaseUrlTx(tx, account, handle))).toBe(`${ORIGIN}/s/${handle}`);
      expect((await getShopDomain(asAdmin)).domain).toMatchObject({ status: 'stopped', checkError: 'mismatch', url: null });
      expect((await platformShopDomains()).find((r) => r.accountId === account)).toMatchObject({ status: 'stopped', checkError: 'mismatch', activatedAt: null, lastCheckedAt: expect.any(String) });
      const trail = await q<{ user_id: string | null; metadata: object }>("SELECT user_id, metadata FROM audit_logs WHERE resource_id=$1 AND action='shop_domain.stopped'", [id]);
      expect(trail).toEqual([{ user_id: null, metadata: { hostname: HOST, from: 'active', to: 'stopped', txt_record: 'mismatch' } }]);
      expect(JSON.stringify(trail)).not.toContain(token);

      await claimShopDomain(asOther, HOST);
      expect(await prove(other)).toBe('verified');
      // The old record back as well: the address is the new owner's.
      expect(await recheck(await found())).toBe('taken');
      expect(await rowOf()).toMatchObject({ status: 'stopped', check_error: 'taken' });
      // The old shop takes it off; staff see that the hosting entry is in use.
      await removeShopDomain(asAdmin);
      expect((await platformShopDomains()).find((r) => r.accountId === account)).toMatchObject({ status: 'removing', liveElsewhere: true });
    });

    it('forgets a miss when the record is back, and needs two new ones', async () => {
      await live();
      expect(await recheck(noRecord)).toBe('missed');
      await later();
      expect(await recheck(await found())).toBe('kept');
      expect(await rowOf()).toMatchObject({ status: 'active', check_error: null });
      expect(await recheck(noRecord)).toBe('missed');
      expect((await rowOf()).status).toBe('active');
    });

    it('can be proven again with Check now, but only staff switch it on', async () => {
      await live();
      await recheck(noRecord);
      await later();
      expect(await recheck(noRecord)).toBe('stopped');
      for (const action of ['activate', 'records', 'deactivate', 'purge'] as const)
        await expect(act(action, { cnameTarget: 'a.up.railway.app', reason: 'A long enough reason' }), action).rejects.toMatchObject({ message: expect.stringContaining('shop_domain_state') });
      auth.member = asAdmin as never;
      expect((await checkRoute()).status).toBe(202);
      expect(await recheck(noRecord)).toBe('stopped');
      expect(await recheck(await found())).toBe('verified');
      expect((await getShopDomain(asAdmin)).domain).toMatchObject({ status: 'verified', checkError: null, url: null });
      clearShopDomainCacheForTests();
      expect(await domainShop(HOST)).toBeNull();
      expect((await act('activate')).status).toBe('active');
      clearShopDomainCacheForTests();
      expect(await domainShop(HOST)).not.toBeNull();
    });

    it('lets staff release a stopped address', async () => {
      await live();
      await recheck(noRecord);
      await later();
      await recheck(noRecord);
      expect((await act('release', { reason: 'The shop was abandoned' })).status).toBe('removing');
    });

    it('gives the worker no other way to change a proven address', async () => {
      await live();
      const { id, token } = await rowOf();
      for (const status of ['pending', 'verified', 'stopped', 'removing'])
        expect(await work(account, (tx) => tx.$executeRaw`UPDATE shop_domains SET status=${status} WHERE id=${id}::uuid`), status).toBe(0);
      const ask = (accountId: string, value: string, result: string) => work(accountId, (tx) => tx.$queryRaw<{ out: string }[]>`SELECT shop_domain_recheck(${id}::uuid, ${value}, ${result}) AS out`);
      await expect(ask(account, token, 'active')).rejects.toBeTruthy();
      expect(await ask(account, 'f'.repeat(32), 'not_found')).toEqual([{ out: 'gone' }]);
      expect(await ask(other, token, 'not_found')).toEqual([{ out: 'gone' }]);
      for (const run of [(tx: TenantTransaction) => tx.$queryRaw`SELECT shop_domain_recheck(${id}::uuid, ${token}, 'not_found')`, (tx: TenantTransaction) => tx.$queryRaw`SELECT * FROM crm_shop_domains_to_recheck()`])
        await expect(app(asAdmin, run)).rejects.toBeTruthy();
      expect(await rowOf()).toMatchObject({ status: 'active', check_error: null });
      // Nor can the seller bring a stopped one back.
      await recheck(noRecord);
      await later();
      await recheck(noRecord);
      for (const status of ['pending', 'verified', 'active'])
        await expect(app(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_domains SET status=${status} WHERE id=${id}::uuid`), status).rejects.toBeTruthy();
    });

    /** Changes the row in another session that has not committed yet, starts `run`, checks that it waits, then commits. */
    const behind = async <T,>(sql: string, run: () => Promise<T>): Promise<T> => {
      await q('BEGIN');
      await q(sql, [account]);
      let done = false;
      const result = run().finally(() => { done = true; });
      result.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const early = done;
      await q('COMMIT');
      expect(early).toBe(false);
      return result;
    };
    /** The check, with the row's id and the DNS answer read before the other session starts. */
    const secondMiss = async () => {
      const { id } = await rowOf();
      return () => handleShopDomainVerifyJob(account, { domainId: id, attempt: 0, manual: true }, noRecord);
    };

    it('wins or loses cleanly against a staff activation', async () => {
      await claimShopDomain(asAdmin, HOST);
      await prove();
      await act('records', { cnameTarget: 'a.up.railway.app' });
      await recheck(noRecord);
      await later();
      const { id } = await rowOf();
      // Activated first: the second miss stops the active address all the same.
      expect(await behind("UPDATE shop_domains SET status='active', activated_at=now() WHERE account_id=$1", await secondMiss())).toBe('stopped');
      // Stopped first: the activation finds no verified address.
      expect(await recheck(await found())).toBe('verified');
      await expect(behind("UPDATE shop_domains SET status='stopped' WHERE account_id=$1", () => platformShopDomainSet({ id, adminEmail: STAFF, action: 'activate' })))
        .rejects.toMatchObject({ message: expect.stringContaining('shop_domain_state') });
      expect((await rowOf()).status).toBe('stopped');
    });

    it('never brings back an address that the seller is taking off', async () => {
      await live();
      await recheck(noRecord);
      await later();
      expect(await behind("UPDATE shop_domains SET status='removing' WHERE account_id=$1", await secondMiss())).toBe('gone');
      expect((await rowOf()).status).toBe('removing');
      await q('DELETE FROM shop_domains WHERE account_id=$1', [account]);
      await live();
      // Stopped while the seller pressed Remove: it is still taken off, and staff still see it.
      await behind("UPDATE shop_domains SET status='stopped' WHERE account_id=$1", () => removeShopDomain(asAdmin));
      expect((await rowOf()).status).toBe('removing');
    });

    it('queues one check per proven address and day', async () => {
      await live();
      await claimShopDomain(asOther, `two.brand-${tag}.com`);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      const day = Date.now(), { id } = await rowOf();
      await scheduleShopDomainChecks(day, true);
      await scheduleShopDomainChecks(day, true);
      expect(await jobs()).toEqual([{ dedupe_key: `shop.domain_verify:${id}:day:${Math.floor(day / 86_400_000)}`, payload: { domainId: id, attempt: 0, manual: true } }]);
      await scheduleShopDomainChecks(day + 86_400_000, true);
      expect(await jobs()).toHaveLength(2);
      expect(await q('SELECT 1 FROM jobs WHERE tenant_id=$1', [other])).toEqual([]);
      // At most one look an hour per process.
      expect(await scheduleShopDomainChecks(day + 86_400_000 + 60_000)).toBe(0);
    });
  });

  it('accepts on the shop’s address only tokens and requests of that shop', async () => {
    await live();
    const buyer = async (accountId: string) => (await q<{ id: string }>(
      "INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha','14155559001') RETURNING id", [accountId, owner]))[0].id;
    const contacts = { [account]: await buyer(account), [other]: await buyer(other) };
    const issue = async (accountId: string) => (await work(accountId, (tx) => issueSessionTx(tx, accountId, {
      sessionId: randomUUID(), contactId: contacts[accountId], conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null,
    }))).url.split('/shop/')[1];
    const [own, theirs] = [await issue(account), await issue(other)];
    const params = (token: string) => ({ params: Promise.resolve({ token }) });
    const request = (method: string, host: string | null, origin = ORIGIN) => new Request(`${ORIGIN}/api/public/shop/x`, { method,
      headers: { 'content-type': 'application/json', origin, 'x-forwarded-for': '203.0.113.9', ...(host ? { 'x-shop-domain': host } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify({ expectedVersion: 1, lines: [] }) });
    expect((await viewSession(request('GET', HOST), params(own))).status).toBe(200);
    expect((await viewSession(request('GET', HOST), params(theirs))).status).toBe(404);
    expect((await viewSession(request('GET', null), params(theirs))).status).toBe(200);
    expect((await putCart(request('PUT', HOST), params(own))).status).toBe(403);
    expect((await putCart(request('PUT', null, shopDomainOrigin(HOST)), params(own))).status).toBe(403);
    expect((await putCart(request('PUT', HOST, shopDomainOrigin(HOST)), params(own))).status).toBe(200);
  });

  it('starts every shop link with the address while it is active, else with the app address', async () => {
    const order = randomUUID();
    await q(`INSERT INTO orders(id,account_id,source,external_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status)
      VALUES($1::uuid,$2,'storefront',$1::text,'INR',1000,0,0,true,1000,'paid')`, [order, account]);
    const links = async () => {
      clearShopDomainCacheForTests();
      return {
        shop: await work(account, (tx) => shopBaseUrlTx(tx, account, handle)), page: (await shopLinker(handle, ORIGIN))(`/s/${handle}/p/x`),
        links: (await getLinkPage(asAdmin)).url, tracking: await work(account, (tx) => orderTrackingUrlTx(tx, account, order)),
      };
    };
    const onApp = { shop: `${ORIGIN}/s/${handle}`, page: `${ORIGIN}/s/${handle}/p/x`, links: `${ORIGIN}/s/${handle}/links`, tracking: expect.stringMatching(new RegExp(`^${ORIGIN}/s/${handle}/track/`)) };
    const own = shopDomainOrigin(HOST);
    expect(await links()).toEqual(onApp);
    await claimShopDomain(asAdmin, HOST);
    expect(await links()).toEqual(onApp);
    await q('DELETE FROM shop_domains WHERE account_id=$1', [account]);
    await live();
    expect(await links()).toEqual({ shop: own, page: `${own}/p/x`, links: `${own}/links`, tracking: expect.stringMatching(new RegExp(`^${own}/track/`)) });
    expect(JSON.stringify(await listReferralCodes(asAdmin))).not.toContain(`${ORIGIN}/s/`);
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    expect(await links()).toEqual(onApp);
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    await removeShopDomain(asAdmin);
    expect(await links()).toEqual(onApp);
  });
});
