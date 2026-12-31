// Purpose 'integration' of the phone app's browser hand-off, for each of the four callbacks against real sign-ins, rows and
// signed states. The providers are answered here by a stub of fetch; every call to one is counted.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { hashToken } from '@/lib/auth/csrf';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, FIXTURE_ORIGIN, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
// The CRMs are called past fetch (safeFetch): the same stub answers for them, so no test reaches a real one.
vi.mock('@/lib/integrations/crm/http', async (original) => ({
  ...(await original<typeof import('@/lib/integrations/crm/http')>()),
  crmFetch: async (_adapter: unknown, url: string) => { const answer = await fetch(url); return { status: answer.status, body: await answer.text() }; },
}));

const SECRET = 'test-only-secret', SHOP = `s6c-${randomUUID().slice(0, 8)}.myshopify.com`, ZOOM_ACCOUNT = `z${randomUUID().slice(0, 8)}`;
const ENV = {
  APP_URL: FIXTURE_ORIGIN, MOBILE_HANDOFF_ENABLED: 'true', SHOPIFY_API_KEY: 'key', SHOPIFY_API_SECRET: SECRET, SHOPIFY_SCOPES: 'read_orders',
  GOOGLE_SHEETS_ENABLED: 'true', GOOGLE_SHEETS_CLIENT_ID: 'id', GOOGLE_SHEETS_CLIENT_SECRET: SECRET, GOOGLE_SHEETS_REDIRECT_URI: '',
  ZOOM_ENABLED: 'true', ZOOM_CLIENT_ID: 'id', ZOOM_CLIENT_SECRET: SECRET, ZOOM_WEBHOOK_SECRET_TOKEN: 'test-only-token',
  ...Object.fromEntries(['HUBSPOT', 'SALESFORCE', 'ZOHO'].flatMap((name) => [[`CRM_${name}_ENABLED`, 'true'], [`CRM_${name}_CLIENT_ID`, 'id'], [`CRM_${name}_CLIENT_SECRET`, SECRET], [`CRM_${name}_REDIRECT_URI`, '']])),
};
interface Provider {
  provider: string; path: string; cookie: string; table: string; connector: string | null; fields: Record<string, string>;
  /** Areas a custom role needs at Manage, and what the website's own start answers with. */
  areas: string[]; start: string; route: () => Promise<{ GET: unknown }>; startRoute: () => Promise<{ POST: unknown }>; params: Record<string, string>;
}
const PROVIDERS: Provider[] = [
  { provider: 'shopify', path: 'shopify', cookie: 'bx_shopify_oauth', table: 'shopify_stores', connector: null, fields: { shop: SHOP }, areas: ['shop'], start: 'install',
    route: () => import('@/app/api/integrations/shopify/callback/route'), startRoute: () => import('@/app/api/integrations/shopify/install/route'), params: {} },
  { provider: 'google_sheets', path: 'google-sheets', cookie: 'bx_gsheets_oauth', table: 'google_sheets_connections', connector: 'connected_by', fields: {}, areas: ['settings', 'contacts'], start: 'connect',
    route: () => import('@/app/api/integrations/google-sheets/callback/route'), startRoute: () => import('@/app/api/integrations/google-sheets/connect/route'), params: {} },
  { provider: 'zoom', path: 'zoom', cookie: 'bx_zoom_oauth', table: 'meeting_connections', connector: 'connected_by', fields: {}, areas: ['appointments'], start: 'connect',
    route: () => import('@/app/api/integrations/zoom/callback/route'), startRoute: () => import('@/app/api/integrations/zoom/connect/route'), params: {} },
  { provider: 'crm:hubspot', path: 'crm/hubspot', cookie: 'bx_crm_hubspot', table: 'crm_connections', connector: 'connected_by', fields: {}, areas: ['settings', 'contacts'], start: 'connect',
    route: () => import('@/app/api/integrations/crm/[provider]/callback/route'), startRoute: () => import('@/app/api/integrations/crm/[provider]/connect/route'), params: { provider: 'hubspot' } },
];

describe.skipIf(!fixtureDatabaseUrls())('hand-off of an integration on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let exchanges = 0;
  const query = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const email = `x.${Buffer.from(JSON.stringify({ email: 'sheets@example.com' })).toString('base64url')}.x`;
  /** The providers' side. */
  async function provider(input: RequestInfo | URL): Promise<Response> {
    const url = String(input instanceof Request ? input.url : input);
    if (/access_token$|\/token$/.test(url)) exchanges++;
    if (url === `https://${SHOP}/admin/oauth/access_token`) return json({ access_token: 'shop-token', scope: 'read_orders' });
    if (url.startsWith(`https://${SHOP}/`)) return json({ data: { webhookSubscriptions: { nodes: [] }, webhookSubscriptionCreate: { webhookSubscription: { id: 'gid://1' }, userErrors: [] } } });
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, id_token: email, scope: 'https://www.googleapis.com/auth/spreadsheets openid email' });
    if (url === 'https://zoom.us/oauth/token') return json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 });
    if (url === 'https://api.zoom.us/v2/users/me') return json({ id: 'u1', account_id: ZOOM_ACCOUNT });
    if (url === 'https://api.hubspot.com/oauth/v3/token') return json({ access_token: 'a', refresh_token: 'r', expires_in: 1800, hub_id: 4242,
      scopes: (await import('@/lib/integrations/crm/hubspot/api')).HUBSPOT_SCOPES });
    throw new Error(`unexpected call: ${new URL(url).host}`);
  }

  async function app(user: FixtureUser, provider?: string) {
    const signed = await signedRequest(user, 'GET', '/');
    const { POST } = await import('./route');
    return POST(new Request(`${FIXTURE_ORIGIN}/api/mobile/handoff`, { method: 'POST',
      headers: { authorization: `Bearer ${decodeURIComponent(signed.headers.get('cookie')!.split('=')[1])}`, 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'integration', provider }) }));
  }
  async function newCode(user: FixtureUser, provider: string): Promise<string> {
    const response = await app(user, provider);
    expect(response.status).toBe(200);
    return ((await response.json()) as { url: string }).url.split('/').pop()!;
  }
  /** One browser: its cookies by name, whatever their path (the routes must choose, not the browser). */
  type Jar = Record<string, string>;
  const header = (jar: Jar) => Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
  function keep(jar: Jar, response: Response): Response {
    for (const line of response.headers.getSetCookie()) {
      const [name, ...value] = line.split(';')[0].split('=');
      if (/Max-Age=0/i.test(line)) delete jar[name]; else jar[name] = value.join('=');
    }
    return response;
  }
  async function complete(jar: Jar, body: unknown, csrf = '') {
    const { POST } = await import('./complete/route');
    return keep(jar, await POST(new Request(`${FIXTURE_ORIGIN}/api/mobile/handoff/complete`, { method: 'POST', body: JSON.stringify(body),
      headers: { origin: FIXTURE_ORIGIN, 'content-type': 'application/json', cookie: header(jar), 'x-csrf-token': csrf } })));
  }
  const begin = (jar: Jar, code: string) => complete(jar, { step: 'start', purpose: 'integration', code });
  const go = (jar: Jar, p: Provider, csrf: string, fields = p.fields) => complete(jar, { step: 'finish', purpose: 'integration', ...fields }, csrf);
  /** The button on the page: the browser stands at the provider's sign-in page, whose address has the state. */
  async function press(user: FixtureUser, p: Provider, jar: Jar = {}) {
    const code = await newCode(user, p.provider);
    const started = await begin(jar, code);
    expect(started.status).toBe(200);
    const { csrf } = await started.json();
    const response = await go(jar, p, csrf);
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).url);
    return { jar, code, csrf: csrf as string, state: url.searchParams.get('state')!, url };
  }
  /** The provider's answer, through the proxy as in production. */
  async function callback(p: Provider, jar: Jar, state: string, extra: Record<string, string> = { code: 'the-code' }) {
    const query = new URLSearchParams({ ...extra, state, ...(p.provider === 'shopify' ? { shop: SHOP, timestamp: String(Math.floor(Date.now() / 1000)) } : {}) });
    if (p.provider === 'shopify') {
      query.sort();
      query.set('hmac', createHmac('sha256', SECRET).update(query.toString()).digest('hex'));
    }
    const url = `${FIXTURE_ORIGIN}/api/integrations/${p.path}/callback?${query}`, headers = { cookie: header(jar), 'sec-fetch-site': 'cross-site' };
    const { proxy } = await import('@/proxy');
    const passed = await proxy(new NextRequest(url, { headers }));
    if (passed.headers.get('x-middleware-next') !== '1') return passed;
    const request = new Request(url, { headers });
    setRouteHeader(request.headers, new URL(url).pathname);
    return keep(jar, await callRoute((await p.route()).GET as Parameters<typeof callRoute>[0], request, p.params));
  }
  const where = (response: Response) => { const to = new URL(response.headers.get('location')!); return to.origin === FIXTURE_ORIGIN ? to.pathname + to.search : to.href; };
  const DONE = '/m/handoff/done';
  const rows = (p: Provider, accountId: string) => query(`SELECT * FROM ${p.table} WHERE account_id=$1`, [accountId]);
  const website = async (user: FixtureUser): Promise<Jar> => { const [name, value] = (await signedRequest(user, 'GET', '/')).headers.get('cookie')!.split('='); return { [name]: value }; };
  const setRole = async (user: FixtureUser, role: string) => {
    await query('UPDATE account_memberships SET role=$3 WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, user.userId, role]);
    clearSessionCacheForTests();
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'handoff-int' }); }, 120_000);
  beforeEach(async () => {
    exchanges = 0;
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    vi.stubGlobal('fetch', vi.fn(provider));
    await query('DELETE FROM auth_rate_limits');
    for (const { table } of PROVIDERS) await query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[pair.a.accountId, pair.b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe.each(PROVIDERS)('$provider', (p) => {
    it('connects the hand-off\'s workspace, ends on the fixed page, and takes every hand-off cookie away', async () => {
      const { jar, code, state } = await press(pair.a.users.admin, p);
      expect(Object.keys(jar).sort()).toEqual(['bnx_handoff_api', 'bnx_handoff_callback', 'bnx_handoff_page', p.cookie].sort());
      const response = await callback(p, jar, state);
      expect(response.status).toBe(303);
      expect(where(response)).toBe(DONE);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(jar).toEqual({});
      const [row] = await rows(p, pair.a.accountId);
      expect(row).toBeTruthy();
      if (p.connector) expect(row[p.connector]).toBe(pair.a.users.admin.userId);
      const [stored] = await query('SELECT provider, finished_at FROM mobile_handoffs WHERE code_hash=$1', [hashToken(code)]);
      expect(stored).toMatchObject({ provider: p.provider, finished_at: expect.any(Date) });
      expect(exchanges).toBe(1);
    });

    it.each(['owner', 'viewer'] as const)('never uses a website sign-in in the same browser: another workspace\'s %s', async (who) => {
      const jar = await website(pair.b.users[who]), own = { ...jar };
      const { state } = await press(pair.a.users.admin, p, jar);
      expect(where(await callback(p, jar, state))).toBe(DONE);
      expect(await rows(p, pair.a.accountId)).toHaveLength(1);
      expect(await rows(p, pair.b.accountId)).toEqual([]);
      expect(jar).toEqual(own);
    });

    it('refuses a stolen state without this hand-off\'s own cookie, also for a signed-in admin', async () => {
      const { jar, state } = await press(pair.a.users.admin, p);
      const thief: Jar = { ...await website(pair.a.users.admin), [p.cookie]: jar[p.cookie] };
      expect(where(await callback(p, { ...thief }, state))).toBe(`${DONE}?result=ended`);
      // With the cookie of another hand-off, which stays usable.
      const other = await press(pair.b.users.owner, p);
      const mixed: Jar = { ...other.jar, [p.cookie]: jar[p.cookie] };
      expect(where(await callback(p, mixed, state))).toBe(`${DONE}?result=ended`);
      expect(mixed.bnx_handoff_callback).toBe(other.jar.bnx_handoff_callback);
      // The cookies of the page and of the completion route do not stand in for the callback's own.
      const { bnx_handoff_callback: _own, ...without } = jar;
      expect(_own).toBeTruthy();
      expect(where(await callback(p, without, state))).toBe(`${DONE}?result=ended`);
      // Also when the same member asked for both.
      const again = await press(pair.a.users.admin, p);
      expect(where(await callback(p, { ...again.jar, [p.cookie]: jar[p.cookie] }, state))).toBe(`${DONE}?result=ended`);
      expect(await query('SELECT id FROM mobile_handoffs WHERE code_hash = ANY($1) AND finished_at IS NOT NULL', [[again.code, other.code].map(hashToken)])).toEqual([]);
      expect(exchanges).toBe(0);
      expect(where(await callback(p, jar, state))).toBe(DONE);
    });

    it('refuses the cookie without the state, and a forged state, as the website\'s path does', async () => {
      const { jar, state } = await press(pair.a.users.admin, p);
      const { [p.cookie]: signed, ...held } = jar;
      for (const [cookies, given] of [[held, state], [jar, `${state.slice(0, -2)}xx`], [{ ...held, [p.cookie]: `${signed.slice(0, -2)}xx` }, state]] as [Jar, string][]) {
        const response = await callback(p, { ...cookies }, given);
        expect(where(response)).toMatch(/^\/settings\?tab=\w+&.*=signed_out$/);
      }
      expect(exchanges).toBe(0);
      expect(await rows(p, pair.a.accountId)).toEqual([]);
    });

    it('refuses the state of one provider on another provider\'s callback', async () => {
      const { jar, state } = await press(pair.a.users.admin, p);
      const other = PROVIDERS[(PROVIDERS.indexOf(p) + 1) % PROVIDERS.length];
      expect(where(await callback(other, { ...jar, [other.cookie]: jar[p.cookie] }, state))).toMatch(/signed_out|result=ended/);
      // A state that this callback signed itself, but for a hand-off of the other provider.
      const mine = await press(pair.a.users.admin, other);
      const [{ id }] = await query('SELECT id FROM mobile_handoffs WHERE code_hash=$1', [hashToken(mine.code)]);
      const [{ id: own }] = await query("SELECT id FROM mobile_handoffs WHERE account_id=$1 AND provider=$2 ORDER BY created_at DESC LIMIT 1", [pair.a.accountId, p.provider]);
      const body = Buffer.from(jar[p.cookie].split('.')[0], 'base64url').toString('utf8').replace(own, id);
      const resigned = await resign(p, body);
      expect(where(await callback(p, { bnx_handoff_callback: mine.jar.bnx_handoff_callback, [p.cookie]: resigned }, state))).toBe(`${DONE}?result=ended`);
      expect(exchanges).toBe(0);
    });

    it('refuses a member made an agent between the start and the callback, and connects after the role is back', async () => {
      const { jar, state } = await press(pair.a.users.admin, p);
      try {
        await setRole(pair.a.users.admin, 'agent');
        expect(where(await callback(p, { ...jar }, state))).toBe(`${DONE}?result=notAdmin`);
      } finally { await setRole(pair.a.users.admin, 'admin'); }
      expect(exchanges).toBe(0);
      expect(where(await callback(p, jar, state))).toBe(DONE);
    });

    it('refuses a signed-out app, an old hand-off, an expired state and the switch being off', async () => {
      const { jar, state, code } = await press(pair.a.users.admin, p);
      const ended = async () => expect(where(await callback(p, { ...jar }, state))).toBe(`${DONE}?result=ended`);
      const sessions = await query('UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL RETURNING id', [pair.a.users.admin.userId]);
      await ended();
      await query('UPDATE auth_sessions SET revoked_at=NULL WHERE id = ANY($1::uuid[])', [sessions.map((s) => s.id)]);
      vi.stubEnv('MOBILE_HANDOFF_ENABLED', '');
      await ended();
      vi.stubEnv('MOBILE_HANDOFF_ENABLED', 'true');
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000 + 1000);
      try { await ended(); } finally { now.mockRestore(); }
      await query("UPDATE mobile_handoffs SET used_at=now()-interval '15 minutes 1 second' WHERE code_hash=$1", [hashToken(code)]);
      await ended();
      expect(exchanges).toBe(0);
    });

    it('takes one answer: no replay, and of two at the same time one connects', async () => {
      const { jar, state, csrf } = await press(pair.a.users.admin, p);
      const before = { ...jar };
      const answers = await Promise.all([callback(p, { ...before }, state), callback(p, { ...before }, state)]);
      expect(answers.map(where).sort()).toEqual([DONE, `${DONE}?result=ended`]);
      expect(where(await callback(p, { ...before }, state))).toBe(`${DONE}?result=ended`);
      expect((await go({ ...before }, p, csrf)).status).toBe(401);
      expect(exchanges).toBe(1);
      expect(await rows(p, pair.a.accountId)).toHaveLength(1);
    });

    it('says that the person declined, and that ends the hand-off', async () => {
      const { jar, state } = await press(pair.a.users.admin, p);
      const before = { ...jar };
      expect(where(await callback(p, jar, state, { error: 'access_denied' }))).toMatch(p.provider === 'shopify' ? /result=notFinished/ : /result=cancelled/);
      expect(where(await callback(p, before, state))).toBe(`${DONE}?result=ended`);
      expect(exchanges).toBe(0);
    });

    it('the website\'s own sign-in ends on settings as before, also beside a hand-off cookie', async () => {
      const { jar: phone } = await press(pair.a.users.admin, p);
      const request = await signedRequest(pair.a.users.owner, 'POST', `/api/integrations/${p.path}/${p.start}`, p.provider === 'shopify' ? { shop: SHOP } : undefined);
      setRouteHeader(request.headers, new URL(request.url).pathname);
      const started = await callRoute((await p.startRoute()).POST as Parameters<typeof callRoute>[0], request, p.params);
      expect(started.status).toBe(200);
      const jar: Jar = { ...phone, ...await website(pair.a.users.owner) };
      keep(jar, started);
      const state = new URL((await started.json()).url).searchParams.get('state')!;
      expect(Buffer.from(jar[p.cookie].split('.')[0], 'base64url').toString('utf8')).not.toMatch(/"h":|null/);
      expect(where(await callback(p, jar, state))).toMatch(/^\/settings\?tab=\w+&.*=connected$/);
      expect(jar.bnx_handoff_callback).toBe(phone.bnx_handoff_callback);
      if (p.connector) expect((await rows(p, pair.a.accountId))[0][p.connector]).toBe(pair.a.users.owner.userId);
    });

    it('judges a custom role as the website does, at every step', async () => {
      const { accountId, users: { agent } } = pair.a;
      const [{ id }] = await query("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Hand-off int','admin') RETURNING id", [accountId]);
      const access = async (levels: Record<string, string>) => { await query('UPDATE account_roles SET access=$2 WHERE id=$1', [id, levels]); clearSessionCacheForTests(); };
      const full = { ...Object.fromEntries(p.areas.map((area) => [area, 'admin'])), chats: 'none' };
      const missing = [{ ads: 'admin', channels: 'admin' }, ...p.areas.map((area) => ({ ...full, [area]: 'agent' })), ...p.areas.map((area) => ({ ...full, [area]: 'none' }))];
      await query("UPDATE account_memberships SET custom_role_id=$3, role='viewer' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId, id]);
      try {
        for (const levels of missing) { await access(levels); expect((await app(agent, p.provider)).status, JSON.stringify(levels)).toBe(403); }
        await access(full);
        const jar: Jar = {}, code = await newCode(agent, p.provider);
        for (const levels of missing) { await access(levels); expect((await begin(jar, code)).status).toBe(403); }
        await access(full);
        const { csrf } = await (await begin(jar, code)).json();
        for (const levels of missing) { await access(levels); expect((await go(jar, p, csrf)).status).toBe(403); }
        await access(full);
        const state = new URL((await (await go(jar, p, csrf)).json()).url).searchParams.get('state')!;
        for (const levels of missing) { await access(levels); expect(where(await callback(p, { ...jar }, state))).toBe(`${DONE}?result=notAdmin`); }
        expect(exchanges).toBe(0);
        await access(full);
        expect(where(await callback(p, jar, state))).toBe(DONE);
        expect(await rows(p, accountId)).toHaveLength(1);
      } finally {
        await query("UPDATE account_memberships SET custom_role_id=NULL, role='agent' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId]);
        await query('DELETE FROM account_roles WHERE id=$1', [id]);
        clearSessionCacheForTests();
      }
    });

    it('refuses the practice workspace, an address that is not allowed and a server without the settings; an agent gets no address', async () => {
      const { accountId, users } = pair.a;
      expect((await app(users.agent, p.provider)).status).toBe(403);
      const { jar, state } = await press(users.admin, p), code = await newCode(users.owner, p.provider);
      await query('UPDATE accounts SET is_demo=true WHERE id=$1', [accountId]);
      try {
        expect(await (await begin({}, code)).json()).toMatchObject({ code: 'demo_workspace' });
        expect(where(await callback(p, { ...jar }, state))).toBe(`${DONE}?result=notAvailable`);
      } finally { await query('UPDATE accounts SET is_demo=false WHERE id=$1', [accountId]); }
      const { clearIpAllowlistForTests } = await import('@/lib/auth/ip-allowlist');
      vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
      vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
      await query(`INSERT INTO account_ip_allowlist(account_id,enabled,entries) VALUES($1,true,'[{"range":"203.0.113.7","label":""}]')`, [accountId]);
      clearIpAllowlistForTests();
      try { expect(where(await callback(p, { ...jar }, state))).toBe(`${DONE}?result=notAvailable`); } finally {
        await query('DELETE FROM account_ip_allowlist WHERE account_id=$1', [accountId]);
        clearIpAllowlistForTests();
      }
      for (const key of ['SHOPIFY_API_KEY', 'GOOGLE_SHEETS_ENABLED', 'ZOOM_ENABLED', 'CRM_HUBSPOT_ENABLED']) vi.stubEnv(key, '');
      // Not 404: the app reads that as "no hand-off at all" and hides Connect for every provider.
      const unset = await app(users.owner, p.provider);
      expect(unset.status).toBe(503);
      expect(await unset.json()).toMatchObject({ code: 'not_available' });
      expect((await begin({}, code)).status).toBe(503);
      expect(exchanges).toBe(0);
    });

    it('counts a start together with the website\'s route', async () => {
      const { RATE_LIMITS } = await import('@/lib/rate-limit');
      const jar: Jar = {}, { csrf } = await (await begin(jar, await newCode(pair.a.users.owner, p.provider))).json();
      for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) expect((await go(jar, p, csrf)).status).toBe(200);
      expect((await go(jar, p, csrf)).status).toBe(429);
      const request = await signedRequest(pair.a.users.owner, 'POST', `/api/integrations/${p.path}/${p.start}`, p.provider === 'shopify' ? { shop: SHOP } : undefined);
      setRouteHeader(request.headers, new URL(request.url).pathname);
      expect((await callRoute((await p.startRoute()).POST as Parameters<typeof callRoute>[0], request, p.params)).status).toBe(429);
    });
  });

  /** A state as the server would sign it, for a body the test changed. */
  async function resign(p: Provider, body: string): Promise<string> {
    const label = { shopify: 'shopify', google_sheets: 'gsheets', zoom: 'zoom', 'crm:hubspot': 'crm' }[p.provider];
    const { crmAdapter } = await import('@/lib/integrations/crm/registry');
    const secret = p.provider === 'crm:hubspot' ? crmAdapter('hubspot').stateSecret() : SECRET;
    const encoded = Buffer.from(body).toString('base64url'), key = createHmac('sha256', secret).update(`bodhinox:${label}:oauth-state:v1`).digest();
    return `${encoded}.${createHmac('sha256', key).update(encoded).digest('base64url')}`;
  }

  it('Zoom also needs the permission and the plan feature, told without a word about a plan', async () => {
    const { accountId, users } = pair.a, zoom = PROVIDERS[2], plan = `s6c_${randomUUID().slice(0, 8)}`;
    const { jar, state } = await press(users.admin, zoom), code = await newCode(users.admin, 'zoom');
    await query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','integrations.meetings')", [accountId]);
    expect((await app(users.admin, 'zoom')).status).toBe(403);
    expect((await app(users.admin, 'shopify')).status).toBe(200);
    expect((await begin({}, code)).status).toBe(403);
    expect(where(await callback(zoom, { ...jar }, state))).toBe(`${DONE}?result=notAdmin`);
    await query('DELETE FROM role_permission_restrictions WHERE account_id=$1', [accountId]);
    await query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'No meetings','{}','{}')`, [plan]);
    await query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [accountId, plan]);
    try {
      const refused = await begin({}, code);
      expect(refused.status).toBe(402);
      expect(await refused.json()).toEqual({ error: 'not_available' });
      expect(where(await callback(zoom, { ...jar }, state))).toBe(`${DONE}?result=notAvailable`);
    } finally {
      await query('DELETE FROM account_subscriptions WHERE account_id=$1', [accountId]);
      await query('DELETE FROM plans WHERE id=$1', [plan]);
    }
    expect(where(await callback(zoom, jar, state))).toBe(DONE);
  });

  it.each([PROVIDERS[0], PROVIDERS[2], PROVIDERS[3]])('says when the workspace has no room for one more: $provider', async (p) => {
    const plan = `s6c_${randomUUID().slice(0, 8)}`;
    await query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Full','{"online_meetings":true}','{"integrations":0}')`, [plan]);
    await query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [pair.a.accountId, plan]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { jar, state } = await press(pair.a.users.admin, p);
      expect(where(await callback(p, jar, state))).toBe(`${DONE}?result=full`);
      expect(await rows(p, pair.a.accountId)).toEqual([]);
    } finally {
      log.mockRestore();
      await query('DELETE FROM account_subscriptions WHERE account_id=$1', [pair.a.accountId]);
      await query('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });

  it('takes only the names the app sends, and only a real store address', async () => {
    const { owner } = pair.a.users;
    for (const name of [undefined, 'hubspot', 'crm:leadsquared', 'crm:other', 'google-sheets']) expect((await app(owner, name)).status, name).toBe(400);
    const jar: Jar = {}, { csrf } = await (await begin(jar, await newCode(owner, 'shopify'))).json();
    for (const shop of ['', 'https://elsewhere.test', 'a.myshopify.com.elsewhere.test']) {
      const response = await go(jar, PROVIDERS[0], csrf, { shop });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_shop' });
    }
    expect((await go(jar, PROVIDERS[0], csrf, { shop: SHOP, next: 'https://elsewhere.test' })).status).toBe(400);
  });

  it('asks a connected Shopify store again for cancelling orders, and says when it was not allowed', async () => {
    const { owner } = pair.a.users, shopify = PROVIDERS[0];
    const connect = async () => {
      const { jar, state, url } = await press(owner, shopify);
      return { scope: url.searchParams.get('scope'), end: where(await callback(shopify, jar, state)) };
    };
    expect(await connect()).toEqual({ scope: 'read_orders', end: DONE });
    // The website's own step gave the permission since; a new approval without it would take it away.
    await query("UPDATE shopify_stores SET scopes='read_orders,write_orders' WHERE account_id=$1", [pair.a.accountId]);
    expect(await connect()).toEqual({ scope: 'read_orders,write_orders', end: `${DONE}?note=cancel_not_allowed` });
  });

  it('signs in to Salesforce with the choices of the page, and to Zoho with the access it has now', async () => {
    const base = { ...PROVIDERS[3], fields: {} as Record<string, string> };
    const sandbox = await press(pair.a.users.owner, { ...base, provider: 'crm:salesforce', fields: { environment: 'sandbox', create_as: 'contact' } });
    expect(sandbox.url.host).toBe('test.salesforce.com');
    expect((await go(sandbox.jar, base, sandbox.csrf, { environment: 'elsewhere' })).status).toBe(400);
    const scope = async () => (await press(pair.a.users.owner, { ...base, provider: 'crm:zoho' })).url.searchParams.get('scope')!;
    const plain = await scope();
    const { ZOHO_UPDATE_SCOPES } = await import('@/lib/integrations/crm/zoho/config');
    await query(`INSERT INTO crm_connections(account_id,provider,status,external_account_id,external_label,credentials_enc,scopes,connected_by) VALUES($1,'zoho','token_invalid','1','x','x',$2,$3)`,
      [pair.a.accountId, ZOHO_UPDATE_SCOPES, pair.a.users.owner.userId]);
    expect((await scope()).length).toBeGreaterThan(plain.length);
  });
});
