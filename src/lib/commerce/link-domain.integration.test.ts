// Backlog 87 on PostgreSQL with the constrained roles: a workspace's own address for its tracked links. Claim, proof and staff steps,
// who may do what, which links open there, what new links start with in every state, and that a shop's address is untouched.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => vi.fn());
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/platform/auth', async (original) => ({ ...(await original<typeof import('@/lib/platform/auth')>()), requirePlatformAdmin: platform }));

import { GET as CLICK } from '@/app/c/[code]/route';
import { GET as REDIRECT } from '@/app/r/[token]/route';
import { GET as LIST, POST as CREATE } from '@/app/api/chat-links/route';
import { PATCH } from '@/app/api/chat-links/[id]/route';
import { GET as EXPORT } from '@/app/api/chat-links/export/route';
import { GET as MINE } from '@/app/api/chat-links/mine/route';
import { GET as PRINT } from '@/app/api/chat-links/print/route';
import { DELETE as REMOVE, GET, POST } from '@/app/api/link-domain/route';
import { POST as CHECK } from '@/app/api/link-domain/check/route';
import { GET as PLATFORM_LIST } from '@/app/api/platform/shop-domains/route';
import { POST as PLATFORM_ACT } from '@/app/api/platform/shop-domains/[id]/route';
import { ForbiddenError } from '@/lib/auth/errors';
import { UNCOUNTED_HEADER } from '@/lib/chat-links/config';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { trackedUrl, type TrackedLinkRun } from '@/lib/flows/link-tracking';
import { platformShopDomains, platformShopDomainSet } from '@/lib/platform/db';
import { RATE_LIMITS, rateLimitStorageKey } from '@/lib/rate-limit';
import { callRoute } from '@/test/tenancy/request-scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { linkOriginTx, seeLinkAddresses } from './link-domain';
import { shopBaseUrlTx } from './shop-base-url';
import { clearShopDomainCacheForTests, domainShop, linkDomainAccount } from './shop-domain-lookup';
import { claimShopDomain, handleShopDomainVerifyJob, scheduleShopDomainChecks, type ResolveHost, type ResolveTxt } from './shop-domains';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const APP = 'https://crm.tenancy.test', PAGE = 'https://shop.example/sale';
const tag = randomUUID().slice(0, 8), HOST = `links.brand-${tag}.com`, OWN = `https://${HOST}`, STAFF = `ops-${tag}@bodhinox.test`;
type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
let a: TenantFixture, b: TenantFixture;
const flows = new Map<string, TrackedLinkRun>();

const api = async (user: FixtureUser, handler: unknown, method: string, body?: unknown, id = '') =>
  callRoute<{ id: string }>(handler as Handler, await signedRequest(user, method, `${APP}/api/x`, body), { id });
const rowOf = async (accountId = a.accountId) => (await q<{ id: string; status: string; token: string; check_error: string | null }>(
  "SELECT id, status, token, check_error FROM shop_domains WHERE account_id=$1 AND purpose='links' ORDER BY created_at DESC LIMIT 1", [accountId]))[0];
const here: ResolveHost = async () => ['203.0.113.4'];
const missing = async (): Promise<never> => { throw Object.assign(new Error('dns'), { code: 'ENOTFOUND' }); };
const silent = async (): Promise<never> => { throw Object.assign(new Error('dns'), { code: 'ETIMEOUT' }); };
async function look(txt: ResolveTxt | null = null, address: ResolveHost = here, accountId = a.accountId) {
  const { id, token } = await rowOf(accountId);
  return handleShopDomainVerifyJob(accountId, { domainId: id, attempt: 0, manual: true }, txt ?? (async () => [[`bodhinox-verify=${token}`]]), undefined, address);
}
const staff = async (action: 'records' | 'activate' | 'deactivate' | 'release' | 'purge', over: object = {}) => {
  await platformShopDomainSet({ id: (await rowOf()).id, adminEmail: STAFF, action, ...over });
  clearShopDomainCacheForTests();
};
async function live(t = a, host = HOST) {
  expect((await api(t.users.admin, POST, 'POST', { hostname: host })).status).toBe(201);
  expect(await look(null, here, t.accountId)).toBe('verified');
  const { id } = await rowOf(t.accountId);
  await platformShopDomainSet({ id, adminEmail: STAFF, action: 'records', cnameTarget: 'abc1.up.railway.app' });
  await platformShopDomainSet({ id, adminEmail: STAFF, action: 'activate' });
  clearShopDomainCacheForTests();
}
/** Two definite misses, six hours apart. */
async function stop(t = a) {
  expect(await look(missing, here, t.accountId)).toBe('missed');
  await q("UPDATE shop_domains SET missed_at=missed_at - interval '6 hours' WHERE account_id=$1", [t.accountId]);
  expect(await look(missing, here, t.accountId)).toBe('stopped');
  clearShopDomainCacheForTests();
}
/** The console's answer for one step, or for the list. */
const ask = async (body?: object, id = '') => {
  const req = new Request(`${APP}/api/platform/shop-domains`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return callRoute((body ? PLATFORM_ACT : PLATFORM_LIST) as unknown as Handler, req, { id });
};
const origin = (t = a) => withTenant(t.users.agent.context, (tx) => linkOriginTx(tx, t.accountId));
const flowLink = (t = a, slot = randomUUID()) => trackedUrl(flows.get(t.accountId)!, 'step', slot, PAGE);
async function chatLink(t = a, over: Record<string, unknown> = {}) {
  const res = await api(t.users.admin, CREATE, 'POST', { name: 'Poster', whatsappConfigId: t.whatsappConfigId, prefill: 'Hi', ...over });
  return { status: res.status, ...(await res.json() as { link: { id: string; code: string; url: string }; code?: string }) };
}
/** The server sees its own address in the URL; only the Host header names the site. */
const request = (path: string, host: string | null, headers: Record<string, string> = {}) =>
  new Request(`https://0.0.0.0:8080${path}`, { headers: { 'user-agent': 'iPhone Mobile', ...(host ? { host } : {}), ...headers } });
const r = (token: string, host: string | null) => REDIRECT(request(`/r/${token}`, host), { params: Promise.resolve({ token }) });
const c = (code: string, host: string | null, headers = {}) => CLICK(request(`/c/${code}`, host, headers), { params: Promise.resolve({ code }) });
const tokenOf = (url: string) => url.split('/r/')[1];
const flowClicks = async (token: string) => (await q<{ click_count: number }>('SELECT click_count FROM flow_tracked_links WHERE token=$1', [token]))[0].click_count;
const chatClicks = async (id: string) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM chat_link_clicks WHERE link_id=$1', [id]))[0].n;

describe.skipIf(!fixtureDatabaseUrls() || !process.env.TEST_PLATFORM_DATABASE_URL)('own address for tracked links on PostgreSQL (backlog 87)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    process.env.PLATFORM_DATABASE_URL = process.env.TEST_PLATFORM_DATABASE_URL;
    ({ a, b } = await createTenantPair({ label: 'linkdomain' }));
    for (const [t, phone] of [[a, '919876543210'], [b, '919876543211']] as const) {
      await q('UPDATE whatsapp_config SET display_phone_number=$2 WHERE id=$1', [t.whatsappConfigId, phone]);
      const flow = randomUUID(), run = randomUUID(), user = t.users.owner.userId;
      await q("INSERT INTO flows(id,account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'Links','keyword','active')", [flow, t.accountId, user]);
      await q("INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,status,started_at) VALUES($1,$2,$3,$4,$5,'completed',now())", [run, t.accountId, flow, user, t.contactId]);
      flows.set(t.accountId, { id: run, account_id: t.accountId, flow_id: flow, contact_id: t.contactId, conversation_id: null });
    }
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', 'true');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    vi.stubEnv('QR_WEB_LINKS_ENABLED', 'true');
    vi.stubEnv('APP_URL', APP);
    vi.stubEnv('NODE_ENV', 'production');
    platform.mockReset().mockResolvedValue({ email: STAFF, userId: a.users.owner.userId });
    clearShopDomainCacheForTests();
    await q('DELETE FROM shop_domains WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    const keys = [a, b].flatMap((t) => ['link-domain', 'admin:chatLink'].map((k) => rateLimitStorageKey(`${k}:${t.users.admin.userId}`, RATE_LIMITS.adminAction.windowMs)));
    await q('DELETE FROM auth_rate_limits WHERE key=ANY($1::text[])', [keys]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('goes from claim to proof to connected without a shop, and only then do new links start with it', async () => {
    const claimed = await api(a.users.admin, POST, 'POST', { hostname: `${OWN.toUpperCase()}/` });
    expect(claimed.status).toBe(201);
    const { token } = await rowOf();
    expect(await claimed.json()).toMatchObject({ shopSaved: true, domain: { hostname: HOST, status: 'pending', url: null,
      records: [{ purpose: 'ownership', type: 'TXT', name: `_bodhinox-shop.${HOST}`, value: `bodhinox-verify=${token}` }] } });
    expect(await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='shop.domain_verify'", [a.accountId])).toHaveLength(1);
    expect(await origin()).toBeNull();
    expect(await look(missing)).toBe('not_found');
    expect((await api(a.users.admin, CHECK, 'POST')).status).toBe(202);
    expect(await look()).toBe('verified');
    expect([await origin(), await linkDomainAccount(HOST)]).toEqual([null, null]);
    expect((await api(a.users.admin, CHECK, 'POST')).status).toBe(409);
    await staff('records', { cnameTarget: 'abc1.up.railway.app' });
    await staff('activate');
    expect([await origin(), await linkDomainAccount(HOST)]).toEqual([OWN, a.accountId]);
    expect((await platformShopDomains()).find((d) => d.accountId === a.accountId)).toMatchObject({ hostname: HOST, purpose: 'links', status: 'active' });
    expect((await ask()).status).toBe(200);

    const link = await chatLink();
    expect(link.link.url).toBe(`${OWN}/c/${link.link.code}`);
    expect(await flowLink()).toMatch(new RegExp(`^${OWN}/r/[0-9a-f]{32}$`));
    for (const [handler, user] of [[LIST, a.users.admin], [EXPORT, a.users.admin], [PRINT, a.users.admin]] as const)
      expect(await (await api(user, handler, 'GET')).text()).toContain(`${OWN}/c/${link.link.code}`);
    expect((await api(a.users.agent, MINE, 'GET')).status).toBe(200);
    expect((await (await api(a.users.admin, PATCH, 'PATCH', { name: 'New' }, link.link.id)).json()).link.url).toBe(link.link.url);
    // The neighbour's links do not change.
    expect((await chatLink(b)).link.url).toContain(`${APP}/c/`);
    expect(await flowLink(b)).toContain(`${APP}/r/`);
  });

  it('[TEN-01] opens only its own workspace\'s links there, counts nothing for a foreign one, and keeps every link on the standard address', async () => {
    const before = await chatLink(), early = tokenOf(await flowLink());
    await live();
    const theirs = await chatLink(b), foreign = tokenOf(await flowLink(b));
    for (const host of [HOST, `${HOST.toUpperCase()}:443`]) {
      expect((await c(before.link.code, host)).headers.get('location')).toContain('https://wa.me/919876543210');
      expect((await r(early, host)).headers.get('location')).toBe(PAGE);
    }
    const unknown = await c('ZZZZZZZ', HOST);
    for (const answer of [await c(theirs.link.code, HOST), await c(theirs.link.code, HOST, { [UNCOUNTED_HEADER]: '1' }), await r(foreign, HOST)]) {
      expect(answer.status).toBe(404);
      expect(answer.headers.get('location')).toBeNull();
      expect(await answer.text()).toBe('Link not found');
    }
    expect(unknown.status).toBe(404);
    expect([await chatClicks(theirs.link.id), await flowClicks(foreign)]).toEqual([0, 0]);
    // A name nobody proved opens nothing at all.
    for (const host of ['links.evil.example', '10.0.0.1', `x.${HOST}`]) expect([(await c(before.link.code, host)).status, (await r(early, host)).status], host).toEqual([404, 404]);
    // The standard address opens everybody's.
    for (const host of ['crm.tenancy.test', null]) {
      for (const code of [before.link.code, theirs.link.code]) expect((await c(code, host)).status).toBe(302);
      for (const token of [early, foreign]) expect((await r(token, host)).status).toBe(302);
    }
    expect((await c(before.link.code, HOST, { [UNCOUNTED_HEADER]: '1' })).status).toBe(302);
  });

  it('opens a campaign link of its own workspace only', async () => {
    await live();
    const tokens = await Promise.all([a, b].map(async (t) => {
      const [{ id }] = await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,tracked_url)
        VALUES($1,$2,'Sale','sale','sent',$3) RETURNING id`, [t.accountId, t.users.owner.userId, PAGE]);
      const [{ click_token }] = await q<{ click_token: string }>(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,click_token)
        VALUES($1,$2,$3,'sent',replace(gen_random_uuid()::text,'-','')) RETURNING click_token`, [t.accountId, id, t.contactId]);
      return click_token;
    }));
    expect((await r(tokens[0], HOST)).headers.get('location')).toBe(PAGE);
    expect((await r(tokens[1], HOST)).status).toBe(404);
    expect(await q('SELECT 1 FROM broadcast_clicks WHERE account_id=$1', [b.accountId])).toHaveLength(0);
    expect((await r(tokens[1], null)).status).toBe(302);
  });

  it('goes back to the standard address at the first missed record, and stops at the second', async () => {
    await live();
    const slot = randomUUID(), first = await flowLink(a, slot);
    expect(first).toContain(OWN);
    // No answer proves nothing.
    expect(await look(silent)).toBe('dns_error');
    expect(await look(null, silent)).toBe('dns_error');
    expect(await origin()).toBe(OWN);
    // The TXT record is there, but the address leads nowhere.
    expect(await look(null, missing)).toBe('missed');
    expect(await origin()).toBeNull();
    // A repeat of the send keeps its token, so the click still counts for it; the link sent first still opens.
    expect(await flowLink(a, slot)).toBe(`${APP}/r/${tokenOf(first)}`);
    expect((await r(tokenOf(first), HOST)).status).toBe(302);
    // Back in time: as before.
    expect(await look()).toBe('kept');
    expect(await origin()).toBe(OWN);
    await stop();
    expect([await origin(), (await r(tokenOf(first), HOST)).status, (await r(tokenOf(first), null)).status]).toEqual([null, 404, 302]);
    expect((await (await api(a.users.agent, GET, 'GET')).json()).domain).toMatchObject({ status: 'stopped', checkError: 'not_found' });
  });

  it('opens sent links again by itself at the first good check after a stop, on the same proof', async () => {
    await live();
    const sent = tokenOf(await flowLink());
    await stop();
    // The daily check asks about it, with nobody pressing anything.
    await q("DELETE FROM jobs WHERE tenant_id=$1", [a.accountId]);
    await scheduleShopDomainChecks(Date.now(), true);
    expect(await q("SELECT payload->>'domainId' AS id FROM jobs WHERE tenant_id=$1 AND type='shop.domain_verify'", [a.accountId])).toEqual([{ id: (await rowOf()).id }]);
    // Not without both records, nor with somebody else's value, nor on silence.
    expect(await look(missing)).toBe('stopped');
    expect(await look(async () => [['bodhinox-verify=' + 'f'.repeat(32)]])).toBe('stopped');
    expect(await look(null, missing)).toBe('stopped');
    expect(await look(null, silent)).toBe('dns_error');
    expect(await look(silent)).toBe('dns_error');
    expect([(await rowOf()).status, await origin(), (await r(sent, HOST)).status]).toEqual(['stopped', null, 404]);
    clearShopDomainCacheForTests();
    expect(await look()).toBe('active');
    expect([(await r(sent, HOST)).headers.get('location'), await origin(), await linkDomainAccount(HOST)]).toEqual([PAGE, OWN, a.accountId]);
    expect(await rowOf()).toMatchObject({ status: 'active', check_error: null });
    // A new miss starts from the beginning.
    expect(await look(missing)).toBe('missed');
    expect(await q("SELECT metadata->>'to' AS after FROM audit_logs WHERE account_id=$1 AND action='shop_domain.proven_again' ORDER BY created_at DESC LIMIT 1", [a.accountId])).toEqual([{ after: 'active' }]);
  });

  it('leaves an address that staff never connected, or switched off, to staff', async () => {
    expect((await api(a.users.admin, POST, 'POST', { hostname: HOST })).status).toBe(201);
    expect(await look()).toBe('verified');
    await stop();
    // Where it leads does not matter before it is connected.
    expect(await look(null, missing)).toBe('verified');
    await staff('records', { cnameTarget: 'abc1.up.railway.app' });
    await staff('activate');
    await staff('deactivate', { reason: 'Checking the certificate' });
    await stop();
    expect(await look()).toBe('verified');
    expect([await origin(), await linkDomainAccount(HOST)]).toEqual([null, null]);
  });

  it('[TEN-01] never comes back over another workspace that proved the name meanwhile, nor after it', async () => {
    await live();
    const sent = tokenOf(await flowLink());
    await stop();
    await live(b);
    const theirs = tokenOf(await flowLink(b));
    expect(await look()).toBe('taken');
    expect([await linkDomainAccount(HOST), (await r(sent, HOST)).status, (await r(theirs, HOST)).status, await origin()]).toEqual([b.accountId, 404, 302, null]);
    // The other one lets go, and staff delete the name at the hosting side: then it must be connected again by hand.
    expect((await api(b.users.admin, REMOVE, 'DELETE')).status).toBe(200);
    expect(await look()).toBe('verified');
    await stop();
    await q("DELETE FROM shop_domains WHERE account_id=$1", [b.accountId]);
    expect(await look()).toBe('verified');
    clearShopDomainCacheForTests();
    expect([await linkDomainAccount(HOST), await origin()]).toEqual([null, null]);
  });

  it('uses the standard address for new links after three days without an answer, while sent links stay', async () => {
    await live();
    const sent = tokenOf(await flowLink()), code = (await chatLink()).link.code;
    const age = (interval: string) => q(`UPDATE shop_domains SET last_checked_at=now() - interval '${interval}' WHERE account_id=$1`, [a.accountId]);
    const card = async () => (await (await api(a.users.agent, GET, 'GET')).json()).domain;
    await age('2 days 23 hours');
    for (const [txt, address] of [[silent, here], [null, silent]] as const) expect(await look(txt, address)).toBe('dns_error');
    expect([await origin(), (await card()).checkError]).toEqual([OWN, null]);
    await age('3 days 1 minute');
    for (const [txt, address] of [[silent, here], [null, silent]] as const) expect(await look(txt, address)).toBe('dns_error');
    expect(await origin()).toBeNull();
    expect(await flowLink()).toContain(`${APP}/r/`);
    expect((await chatLink()).link.url).toContain(`${APP}/c/`);
    expect(await card()).toMatchObject({ status: 'active', checkError: 'dns_error' });
    expect([(await r(sent, HOST)).status, (await c(code, HOST)).status]).toEqual([302, 302]);
    expect(await look()).toBe('kept');
    expect([await origin(), (await card()).checkError]).toEqual([OWN, null]);
  });

  // The statements of the release before this feature (b8ae25268), word for word.
  it('hides itself from an older release, which then never takes it for the address of the shop', async () => {
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness') ON CONFLICT (account_id) DO UPDATE SET published=true, handle=EXCLUDED.handle", [a.accountId, `ld-${tag}`]);
    await live();
    const { id, token } = await rowOf(), accountId = a.accountId, shopHost = `shop.brand-${tag}.com`;
    const app = <T,>(run: (tx: TenantTransaction) => Promise<T>) => withTenant(a.users.admin.context, run);
    const worker = <T,>(run: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, run, getWorkerPrisma());
    const loadLive = (tx: TenantTransaction) => tx.$queryRaw<{ id: string; hostname: string }[]>`SELECT id::text AS id, hostname, token, status, check_error, last_checked_at, cname_target,
      provider_txt_name, provider_txt_value
    FROM shop_domains WHERE account_id=${accountId}::uuid AND status<>'removing'`;
    const base = (tx: TenantTransaction) => tx.$queryRaw<{ hostname: string }[]>`SELECT d.hostname FROM shop_domains d
      JOIN shop_storefronts s ON s.account_id=d.account_id AND s.published
      WHERE d.account_id=${accountId}::uuid AND d.status='active'`;
    const site = (tx: TenantTransaction) => tx.$queryRaw<{ hostname: string }[]>`SELECT hostname FROM shop_domains WHERE account_id=${accountId}::uuid AND status='active'`;
    const remove = (tx: TenantTransaction) => tx.$queryRaw<unknown[]>`UPDATE shop_domains SET status='removing'
      WHERE account_id=${accountId}::uuid AND status IN ('verified','active','stopped') RETURNING id::text AS id, hostname`;
    const drop = (tx: TenantTransaction) => tx.$queryRaw<unknown[]>`DELETE FROM shop_domains
      WHERE account_id=${accountId}::uuid AND status='pending' RETURNING id::text AS id, hostname`;
    for (const as of [app, worker]) for (const read of [loadLive, base, site]) expect(await as(read)).toEqual([]);
    expect(await worker((tx) => tx.$queryRaw<unknown[]>`
    SELECT hostname, token, created_at, status FROM shop_domains WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status<>'removing'`)).toEqual([]);
    expect([await app(remove), await app(drop)]).toEqual([[], []]);
    await q("UPDATE shop_domains SET status='pending' WHERE id=$1", [id]);
    expect(await app(drop)).toEqual([]);
    expect(await worker((tx) => tx.$executeRaw`UPDATE shop_domains SET check_error=${'not_found'}, last_checked_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND token=${token} AND status='pending'`)).toBe(0);
    await q("UPDATE shop_domains SET status='active' WHERE id=$1", [id]);
    // Public lookups and the console of the older release.
    expect(await getWorkerPrisma().$queryRaw`SELECT account_id::text AS account_id, handle FROM resolve_shop_domain(${HOST})`).toEqual([]);
    expect(await getWorkerPrisma().$queryRaw`SELECT hostname FROM resolve_shop_handle_domain(${`ld-${tag}`})`).toEqual([]);
    const listed = async () => (await q<{ hostname: string }>('SELECT hostname FROM crm_platform_shop_domains() WHERE account_id=$1', [accountId])).map((row) => row.hostname);
    expect(await listed()).toEqual([]);
    // The shop takes an address of its own beside it, and lets go of that one only. The links' name stays taken.
    const [{ id: shopId }] = await app((tx) => tx.$queryRaw<{ id: string }[]>`INSERT INTO shop_domains(account_id,hostname,created_by)
        VALUES(${accountId}::uuid,${shopHost},${a.users.admin.userId}::uuid) RETURNING id::text AS id`);
    await q("UPDATE shop_domains SET status='active', verified_at=now(), activated_at=now() WHERE id=$1", [shopId]);
    for (const as of [app, worker]) for (const read of [loadLive, base, site]) expect((await as<{ hostname: string }[]>(read)).map((row) => row.hostname)).toEqual([shopHost]);
    expect(await listed()).toEqual([shopHost]);
    expect(await app(remove)).toMatchObject([{ id: shopId }]);
    expect(await withTenant(b.users.admin.context, (tx) => tx.$queryRaw`SELECT shop_domain_taken(${HOST}) AS taken`)).toEqual([{ taken: true }]);
    // Nothing happened to it, and this release goes on with it.
    expect(await rowOf()).toMatchObject({ id, status: 'active', token });
    expect([await origin(), await linkDomainAccount(HOST)]).toEqual([OWN, accountId]);
    // The setting ends with its transaction and crosses no workspace.
    expect(await withTenant(b.users.admin.context, async (tx) => { await seeLinkAddresses(tx); return tx.$queryRaw`SELECT id FROM shop_domains WHERE id=${id}::uuid`; })).toEqual([]);
    await q('DELETE FROM shop_domains WHERE id=$1', [shopId]);
  });

  it('lets staff release an address with both switches off, and do nothing else', async () => {
    await live();
    const { id } = await rowOf();
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    const rows = async () => (await (await ask()).json()).domains.filter((d: { id: string }) => d.id === id);
    expect(await rows()).toMatchObject([{ hostname: HOST, purpose: 'links', status: 'active' }]);
    expect((await ask({ action: 'records', cnameTarget: 'abc2.up.railway.app' }, id)).status).toBe(404);
    expect((await ask({ action: 'release', reason: 'short' }, id)).status).toBe(400);
    expect(await (await ask({ action: 'release', reason: 'Going back to the last release' }, id)).json()).toEqual({ status: 'removing' });
    expect((await ask({ action: 'activate' }, id)).status).toBe(404);
    expect((await ask({ action: 'purge' }, id)).status).toBe(200);
    expect(await rowOf()).toBeUndefined();
    platform.mockRejectedValue(new ForbiddenError());
    expect([(await ask()).status, (await ask({ action: 'purge' }, id)).status]).toEqual([403, 403]);
  });

  it('stops at once when it is taken off, and the links go on at the standard address', async () => {
    await live();
    const link = await chatLink();
    expect((await c(link.link.code, HOST)).status).toBe(302);
    expect((await api(a.users.admin, REMOVE, 'DELETE')).status).toBe(200);
    expect([(await c(link.link.code, HOST)).status, (await c(link.link.code, null)).status, await origin()]).toEqual([404, 302, null]);
    expect((await api(a.users.admin, REMOVE, 'DELETE')).status).toBe(404);
  });

  it('lets admins change it, agents read it and nobody else, and answers 404 with the switch off', async () => {
    expect((await api(a.users.viewer, GET, 'GET')).status).toBe(403);
    for (const user of [a.users.viewer, a.users.agent])
      for (const [handler, method] of [[POST, 'POST'], [CHECK, 'POST'], [REMOVE, 'DELETE']] as const)
        expect((await api(user, handler, method, method === 'POST' ? { hostname: HOST } : undefined)).status, `${user.role} ${method}`).toBe(403);
    expect(await rowOf()).toBeUndefined();
    await live();
    expect((await (await api(a.users.agent, GET, 'GET')).json()).domain.hostname).toBe(HOST);
    expect((await (await api(b.users.admin, GET, 'GET')).json()).domain).toBeNull();
    const code = (await chatLink()).link.code;
    vi.stubEnv('LINK_CUSTOM_DOMAIN_ENABLED', '');
    for (const [handler, method] of [[GET, 'GET'], [POST, 'POST'], [CHECK, 'POST'], [REMOVE, 'DELETE']] as const)
      expect((await api(a.users.admin, handler, method)).status, method).toBe(404);
    expect([await origin(), await look()]).toEqual([null, 'off']);
    expect(await scheduleShopDomainChecks(Date.now(), true)).toBe(0);
    // Exactly today: nobody looks at the Host.
    expect((await c(code, 'anything.example')).status).toBe(302);
  });

  it('gives one address to one workspace and one use, and is never the address of the shop', async () => {
    await live();
    expect(await (await api(b.users.admin, POST, 'POST', { hostname: HOST })).json()).toMatchObject({ code: 'domain_taken' });
    expect(await (await api(a.users.admin, POST, 'POST', { hostname: `go.${HOST}` })).json()).toMatchObject({ code: 'domain_exists' });
    expect(await (await api(b.users.admin, POST, 'POST', { hostname: 'x.tenancy.test/path' })).json()).toMatchObject({ code: 'invalid_domain' });
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness') ON CONFLICT (account_id) DO UPDATE SET published=true, handle=EXCLUDED.handle", [a.accountId, `ld-${tag}`]);
    await q('UPDATE account_subscriptions SET plan_id=$2 WHERE account_id=$1', [a.accountId, 'basic']);
    const admin = { ...a.users.admin.context, userId: a.users.admin.userId };
    await expect(claimShopDomain(admin, HOST)).rejects.toMatchObject({ code: 'domain_taken' });
    // The links' address opens no shop, and the shop keeps its own address beside it.
    expect(await domainShop(HOST)).toBeNull();
    expect(await withTenant(a.users.admin.context, (tx) => shopBaseUrlTx(tx, a.accountId, `ld-${tag}`))).toBe(`${APP}/s/ld-${tag}`);
    expect((await claimShopDomain(admin, `shop.brand-${tag}.com`)).domain).toMatchObject({ status: 'pending', hostname: `shop.brand-${tag}.com` });
    expect(await origin()).toBe(OWN);
    // Two proofs of one name: the database lets only one through.
    await q("INSERT INTO shop_domains(account_id,hostname,purpose) VALUES($1,$2,'links')", [b.accountId, HOST]);
    expect(await look(null, here, b.accountId)).toBe('taken');
  });

  it('lets no role but staff connect an address, change its use or look addresses up', async () => {
    await live();
    const { id } = await rowOf();
    await expect(withTenant(a.users.admin.context, async (tx) => { await seeLinkAddresses(tx); return tx.$executeRaw`UPDATE shop_domains SET purpose='shop' WHERE id=${id}::uuid`; })).rejects.toThrow(/permission denied/i);
    await expect(withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE shop_domains SET purpose='shop' WHERE id=${id}::uuid`, getWorkerPrisma())).rejects.toThrow(/permission denied/i);
    await expect(getPrisma().$queryRaw`SELECT * FROM resolve_link_domain(${HOST})`).rejects.toThrow(/permission denied/i);
    expect(await withTenant(b.users.admin.context, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_domains WHERE id=${id}::uuid`)).toEqual([]);
  });

  it('opens no web address that is a tracked link again, so nobody goes round in a circle', async () => {
    const early = await chatLink(a, { whatsappConfigId: undefined, prefill: undefined, name: 'Menu', webUrl: `${OWN}/c/ABC2345` });
    expect(early.status).toBe(201);
    expect((await c(early.link.code, null)).status).toBe(302);
    await live();
    expect([(await c(early.link.code, HOST)).status, (await c(early.link.code, null)).status]).toEqual([404, 404]);
    expect(await chatLink(a, { whatsappConfigId: undefined, prefill: undefined, name: 'Menu', webUrl: `${OWN}/c/ABC2345` })).toMatchObject({ status: 400, code: 'web_address' });
  });
});
