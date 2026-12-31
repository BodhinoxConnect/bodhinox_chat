// The phone app's browser hand-off against real sign-ins, memberships and row rules: who gets an address, that it works
// once, for one purpose and one workspace, and that its cookie opens nothing else. Meta is never called.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { hashToken } from '@/lib/auth/csrf';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, FIXTURE_ORIGIN, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const meta = vi.hoisted(() => ({ tokens: [] as string[], fail: false }));
vi.mock('@/lib/meta-ads/graph', async (original) => ({
  ...(await original<typeof import('@/lib/meta-ads/graph')>()),
  exchangeLoginToken: async (_config: unknown, token: string) => {
    meta.tokens.push(token);
    if (meta.fail) throw new Error('refused by the test');
    return { accessToken: `long-${token}` };
  },
  getGrantedScopes: async () => ['ads_read'],
}));

describe.skipIf(!fixtureDatabaseUrls())('browser hand-off on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const plan = `handoff_${randomUUID().slice(0, 8)}`;
  const query = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;

  /** A request of the phone app: the member's access token and no cookie. */
  async function app(user: FixtureUser, body: unknown = { purpose: 'meta_ads' }, extra: Record<string, string> = {}) {
    const signed = await signedRequest(user, 'GET', '/');
    const token = decodeURIComponent(signed.headers.get('cookie')!.split('=')[1]);
    const { POST } = await import('./route');
    return POST(new Request(`${FIXTURE_ORIGIN}/api/mobile/handoff`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body),
    }));
  }
  async function newCode(user: FixtureUser): Promise<string> {
    const response = await app(user);
    expect(response.status).toBe(200);
    return ((await response.json()) as { url: string }).url.split('/').pop()!;
  }
  /** The page's request, through the proxy as in production. */
  async function complete(body: unknown, { cookie = '', csrf, origin = FIXTURE_ORIGIN }: { cookie?: string; csrf?: string; origin?: string } = {}) {
    const headers: Record<string, string> = { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) };
    const url = `${FIXTURE_ORIGIN}/api/mobile/handoff/complete`;
    const { proxy } = await import('@/proxy');
    const passed = await proxy(new NextRequest(url, { method: 'POST', headers, body: JSON.stringify(body) }));
    if (passed.headers.get('x-middleware-next') !== '1') return passed;
    const { POST } = await import('./complete/route');
    return POST(new Request(url, { method: 'POST', headers, body: JSON.stringify(body) }));
  }
  /** The button on the page: the browser's cookie header and the csrf value. */
  async function press(code: string, website = '') {
    const response = await complete({ step: 'start', purpose: 'meta_ads', code }, { cookie: website });
    expect(response.status).toBe(200);
    const set = response.headers.getSetCookie();
    const api = set.find((c) => c.startsWith('bnx_handoff_api='))!.split(';')[0];
    return { cookie: [api, website].filter(Boolean).join('; '), value: api.split('=')[1], set, csrf: (await response.json()).csrf as string };
  }
  const finish = (held: { cookie: string; csrf: string }, accessToken = 'user-token', origin?: string) =>
    complete({ step: 'finish', purpose: 'meta_ads', accessToken }, { ...held, origin });
  const connections = (accountId: string) => query('SELECT status, connected_by FROM meta_ad_connections WHERE account_id=$1', [accountId]);
  const page = async (code: string, cookie?: string) => (await import('@/lib/mobile/handoff')).readHandoffPage(code, cookie);
  const websiteCookie = async (user: FixtureUser) => (await signedRequest(user, 'GET', '/')).headers.get('cookie')!;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'handoff' });
    await query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Hand-off test','{}','{}')`, [plan]);
  }, 120_000);
  beforeEach(async () => {
    Object.assign(meta, { tokens: [], fail: false });
    for (const [key, value] of Object.entries({ APP_URL: FIXTURE_ORIGIN, MOBILE_HANDOFF_ENABLED: 'true', META_ADS_ENABLED: 'true',
      META_APP_ID: '1234567890', META_ADS_LOGIN_CONFIG_ID: '987654321' })) vi.stubEnv(key, value);
    await query('DELETE FROM auth_rate_limits');
    await query('DELETE FROM meta_ad_connections WHERE account_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await query('DELETE FROM plans WHERE id=$1', [plan]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('gives an admin of the app one address, and stores only its digest', async () => {
    const response = await app(pair.a.users.admin);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const { url, expires_in } = await response.json();
    expect(expires_in).toBe(300);
    expect(url).toMatch(/^https:\/\/crm\.tenancy\.test\/m\/handoff\/[A-Za-z0-9_-]{43}$/);
    const code = url.split('/').pop()!;
    const [row] = await query('SELECT * FROM mobile_handoffs WHERE code_hash=$1', [hashToken(code)]);
    expect(row).toMatchObject({ account_id: pair.a.accountId, user_id: pair.a.users.admin.userId, purpose: 'meta_ads', used_at: null, finished_at: null });
    expect(row.expires_at.getTime() - row.created_at.getTime()).toBe(300_000);
    expect(JSON.stringify(row)).not.toContain(code);
    const audit = await query("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='mobile.handoff_created' AND resource_id=$2", [pair.a.accountId, row.id]);
    expect(audit).toEqual([{ user_id: pair.a.users.admin.userId, metadata: { purpose: 'meta_ads' } }]);
  });

  it('refuses everyone but an admin with the app\'s own sign-in', async () => {
    expect((await app(pair.a.users.agent)).status).toBe(403);
    expect((await app(pair.a.users.viewer)).status).toBe(403);
    const { POST } = await import('./route');
    // A website sign-in, also beside a token, and no sign-in.
    expect((await POST(await signedRequest(pair.a.users.owner, 'POST', '/api/mobile/handoff', { purpose: 'meta_ads' }))).status).toBe(401);
    expect((await app(pair.a.users.owner, undefined, { cookie: await websiteCookie(pair.a.users.owner) })).status).toBe(401);
    expect((await POST(new Request(`${FIXTURE_ORIGIN}/api/mobile/handoff`, { method: 'POST', body: '{}' }))).status).toBe(401);
    expect((await app(pair.a.users.owner, { purpose: 'billing' })).status).toBe(400);
    expect((await app(pair.a.users.owner, { purpose: 'meta_ads', next: 'https://elsewhere.test' })).status).toBe(400);
  });

  it('answers 404 handoff_disabled while the switch is off, and for a purpose this server cannot do yet', async () => {
    const code = await newCode(pair.a.users.owner);
    const off = async (response: Response) => { expect(response.status).toBe(404); expect(await response.json()).toMatchObject({ error: 'handoff_disabled' }); };
    for (const purpose of ['whatsapp_signup', 'integration']) await off(await app(pair.a.users.owner, { purpose }));
    vi.stubEnv('META_ADS_ENABLED', '');
    await off(await app(pair.a.users.owner));
    vi.stubEnv('META_ADS_ENABLED', 'true');
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', '');
    const response = await app(pair.a.users.owner);
    expect(await response.clone().json()).toMatchObject({ code: 'handoff_disabled' });
    await off(response);
    expect(await page(code)).toBeNull();
    await off(await complete({ step: 'start', purpose: 'meta_ads', code }));
  });

  it('allows 10 addresses an hour for a member', async () => {
    for (let i = 0; i < 10; i++) expect((await app(pair.a.users.owner)).status).toBe(200);
    expect((await app(pair.a.users.owner)).status).toBe(429);
    expect((await app(pair.a.users.admin)).status).toBe(200);
  });

  it('opening the page never spends the code, the button does, and only once', async () => {
    const code = await newCode(pair.a.users.owner);
    for (let i = 0; i < 3; i++) expect(await page(code)).toMatchObject({ purpose: 'meta_ads', workspace: 'handoff workspace a', csrf: null });
    expect((await query('SELECT used_at FROM mobile_handoffs WHERE code_hash=$1', [hashToken(code)]))[0].used_at).toBeNull();

    const start = () => complete({ step: 'start', purpose: 'meta_ads', code });
    const answers = await Promise.all([start(), start()]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 410]);
    expect((await start()).status).toBe(410);
    // Ended for every browser but the one that pressed the button.
    expect(await page(code)).toBeNull();
    expect(await page(code, 'x'.repeat(43))).toBeNull();
    const won = answers.find((r) => r.status === 200)!;
    const cookie = won.headers.getSetCookie()[0].split(';')[0].split('=')[1];
    expect(await page(code, cookie)).toMatchObject({ csrf: (await won.json()).csrf });
    const audit = await query("SELECT user_id FROM audit_logs WHERE account_id=$1 AND action='mobile.handoff_used' AND resource_id=(SELECT id::text FROM mobile_handoffs WHERE code_hash=$2)", [pair.a.accountId, hashToken(code)]);
    expect(audit).toEqual([{ user_id: pair.a.users.owner.userId }]);
  });

  it('sets one cookie for the page and one for the completion route, both hidden from scripts', async () => {
    const { set } = await press(await newCode(pair.a.users.owner));
    expect(set).toHaveLength(2);
    expect(set.find((c) => c.startsWith('bnx_handoff_page='))).toMatch(/Path=\/m\/handoff;.*Max-Age=900;.*HttpOnly; SameSite=lax/i);
    expect(set.find((c) => c.startsWith('bnx_handoff_api='))).toMatch(/Path=\/api\/mobile\/handoff;.*Max-Age=900;.*HttpOnly; SameSite=strict/i);
  });

  it('ends with the sign-in it came from: a longer phone sign-in only counts while its switch is on', async () => {
    vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', 'true');
    const code = await newCode(pair.a.users.owner);
    await query(`UPDATE auth_sessions SET client_mode='token', created_at=now()-interval '8 days', expires_at=now()+interval '30 days'
      WHERE id=(SELECT session_id FROM mobile_handoffs WHERE code_hash=$1)`, [hashToken(code)]);
    expect(await page(code)).toMatchObject({ purpose: 'meta_ads' });
    vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', '');
    expect(await page(code)).toBeNull();
    expect((await complete({ step: 'start', purpose: 'meta_ads', code })).status).toBe(410);
  });

  it('ends an expired code and an expired cookie', async () => {
    const late = await newCode(pair.a.users.owner);
    await query("UPDATE mobile_handoffs SET expires_at=now()-interval '1 second' WHERE code_hash=$1", [hashToken(late)]);
    expect(await page(late)).toBeNull();
    expect((await complete({ step: 'start', purpose: 'meta_ads', code: late })).status).toBe(410);
    expect(await page('not-a-code')).toBeNull();

    const code = await newCode(pair.a.users.owner);
    const held = await press(code);
    await query("UPDATE mobile_handoffs SET used_at=now()-interval '15 minutes 1 second' WHERE code_hash=$1", [hashToken(code)]);
    expect((await finish(held)).status).toBe(401);
    expect(await page(code, held.value)).toBeNull();
    expect(meta.tokens).toEqual([]);
  });

  it('a code or cookie of another purpose is refused', async () => {
    const code = await newCode(pair.a.users.owner), other = await newCode(pair.a.users.owner);
    const held = await press(other);
    await query("UPDATE mobile_handoffs SET purpose='whatsapp_signup' WHERE code_hash = ANY($1)", [[hashToken(code), hashToken(other)]]);
    expect((await complete({ step: 'start', purpose: 'meta_ads', code })).status).toBe(410);
    expect((await finish(held)).status).toBe(401);
    expect((await complete({ step: 'start', purpose: 'whatsapp_signup', code })).status).toBe(400);
    expect(meta.tokens).toEqual([]);
  });

  it('connects the hand-off\'s workspace in a browser signed in to the website as another member', async () => {
    const website = await websiteCookie(pair.b.users.owner);
    const code = await newCode(pair.a.users.admin);
    const held = await press(code, website);
    const response = await finish(held);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.getSetCookie().every((c) => /Max-Age=0/i.test(c))).toBe(true);
    expect(meta.tokens).toEqual(['user-token']);
    expect(await connections(pair.a.accountId)).toEqual([{ status: 'pending', connected_by: pair.a.users.admin.userId }]);
    expect(await connections(pair.b.accountId)).toEqual([]);
    // Finished: the cookie is spent too, and a website sign-in alone was never enough.
    expect((await finish(held)).status).toBe(401);
    expect(await page(code, held.value)).toBeNull();
    expect((await complete({ step: 'finish', purpose: 'meta_ads', accessToken: 'x' }, { cookie: website })).status).toBe(401);
  });

  it('shows who asked, with the email address masked, and never gives the full one to the page', async () => {
    const { users } = pair.a;
    const shown = await page(await newCode(users.admin));
    expect(shown!.requestedBy).toBe(`${users.admin.email[0]}***@example.invalid`);
    expect(JSON.stringify(shown)).not.toContain(users.admin.email);
  });

  it('ends the first page when a second address is opened in the same browser, and connects only the second', async () => {
    const first = await press(await newCode(pair.b.users.owner)), second = await press(await newCode(pair.a.users.owner));
    // The browser holds one hand-off cookie: the newer one. The first page still sends its own csrf value.
    const response = await finish({ cookie: second.cookie, csrf: first.csrf });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'handoff_ended' });
    expect(meta.tokens).toEqual([]);
    expect((await finish(second)).status).toBe(200);
    expect(await connections(pair.a.accountId)).toHaveLength(1);
    expect(await connections(pair.b.accountId)).toEqual([]);
  });

  it('refuses a wrong Origin and a missing or wrong csrf value', async () => {
    const code = await newCode(pair.a.users.owner);
    expect((await complete({ step: 'start', purpose: 'meta_ads', code }, { origin: 'https://elsewhere.test' })).status).toBe(403);
    const held = await press(code);
    expect((await finish(held, 'user-token', 'https://elsewhere.test')).status).toBe(403);
    expect((await finish({ cookie: held.cookie, csrf: '' })).status).toBe(401);
    expect((await finish({ cookie: held.cookie, csrf: 'wrong' })).status).toBe(401);
    expect(meta.tokens).toEqual([]);
    expect((await finish(held)).status).toBe(200);
  });

  it('reads the member again at every step: role, membership, sign-in', async () => {
    const { users, accountId } = pair.a;
    const role = (value: string) => query('UPDATE account_memberships SET role=$3 WHERE account_id=$1 AND user_id=$2', [accountId, users.admin.userId, value]);
    const code = await newCode(users.admin);
    try {
      await role('agent');
      expect((await complete({ step: 'start', purpose: 'meta_ads', code })).status).toBe(403);
      await role('admin');
      // The refusal did not spend the code.
      const held = await press(code);
      await role('agent');
      expect((await finish(held)).status).toBe(403);
      await role('admin');
      const signedOut = await query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL RETURNING id", [users.admin.userId]);
      expect((await finish(held)).status).toBe(401);
      await query('UPDATE auth_sessions SET revoked_at=NULL WHERE id = ANY($1::uuid[])', [signedOut.map((s) => s.id)]);
      await query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [accountId, users.admin.userId]);
      expect((await finish(held)).status).toBe(401);
    } finally {
      await query('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [accountId, users.admin.userId, 'admin']);
      await role('admin');
    }
    expect(meta.tokens).toEqual([]);
  });

  it('judges a custom role by its level for what is connected, at every step, as the website does', async () => {
    const { accountId, users: { agent } } = pair.a;
    const { clearSessionCacheForTests } = await import('@/lib/auth/session-cache');
    const [{ id }] = await query("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Hand-off test','admin') RETURNING id", [accountId]);
    const access = async (levels: Record<string, string>) => {
      await query('UPDATE account_roles SET access=$2 WHERE id=$1', [id, levels]);
      clearSessionCacheForTests();
    };
    // The member's own row holds the standing role, here a viewer: the level of the area decides, not that one.
    await query("UPDATE account_memberships SET custom_role_id=$3, role='viewer' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId, id]);
    try {
      for (const levels of [{}, { ads: 'none' }, { ads: 'agent', channels: 'admin', settings: 'admin' }] as Record<string, string>[]) {
        await access(levels);
        expect((await app(agent)).status, JSON.stringify(levels)).toBe(403);
      }
      await access({ ads: 'admin', chats: 'none' });
      const code = await newCode(agent);
      for (const level of ['agent', 'none']) {
        await access({ ads: level });
        expect((await complete({ step: 'start', purpose: 'meta_ads', code })).status, level).toBe(403);
      }
      await access({ ads: 'admin', chats: 'none' });
      const held = await press(code);
      await access({ ads: 'viewer' });
      expect((await finish(held)).status).toBe(403);
      expect(meta.tokens).toEqual([]);
      await access({ ads: 'admin', chats: 'none' });
      expect((await finish(held)).status).toBe(200);
      expect(await connections(accountId)).toEqual([{ status: 'pending', connected_by: agent.userId }]);
    } finally {
      await query("UPDATE account_memberships SET custom_role_id=NULL, role='agent' WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId]);
      await query('DELETE FROM account_roles WHERE id=$1', [id]);
      clearSessionCacheForTests();
    }
  });

  it('repeats the checks of the website\'s connect route: plan, practice workspace, allowed addresses', async () => {
    const { accountId, users } = pair.a;
    const code = await newCode(users.owner);
    const start = () => complete({ step: 'start', purpose: 'meta_ads', code });
    await query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [accountId, plan]);
    const noPlan = await start();
    expect(noPlan.status).toBe(402);
    expect(await noPlan.json()).toEqual({ error: 'not_available' });
    await query('DELETE FROM account_subscriptions WHERE account_id=$1', [accountId]);

    await query('UPDATE accounts SET is_demo=true WHERE id=$1', [accountId]);
    const practice = await start();
    expect(practice.status).toBe(403);
    expect(await practice.json()).toMatchObject({ code: 'demo_workspace' });
    await query('UPDATE accounts SET is_demo=false WHERE id=$1', [accountId]);

    const { clearIpAllowlistForTests } = await import('@/lib/auth/ip-allowlist');
    vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
    await query(`INSERT INTO account_ip_allowlist(account_id,enabled,entries) VALUES($1,true,'[{"range":"203.0.113.7","label":""}]')`, [accountId]);
    clearIpAllowlistForTests();
    const elsewhere = await start();
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.json()).toEqual({ error: 'ip_not_allowed' });
    await query('DELETE FROM account_ip_allowlist WHERE account_id=$1', [accountId]);
    clearIpAllowlistForTests();
    // None of the refusals spent the code.
    expect((await start()).status).toBe(200);
  });

  it('refuses the 11th connect of an hour for the workspace, counted together with the website', async () => {
    const { users } = pair.a;
    const held = await press(await newCode(users.owner));
    meta.fail = true;
    const { POST } = await import('@/app/api/meta-ads/connect/route');
    expect((await POST(await signedRequest(users.admin, 'POST', '/api/meta-ads/connect', { accessToken: 'website' }))).status).not.toBe(429);
    // A failed try leaves the cookie open for another one.
    for (let i = 0; i < 9; i++) expect((await finish(held)).status).toBe(502);
    meta.fail = false;
    expect((await finish(held)).status).toBe(429);
    expect(meta.tokens).toHaveLength(10);
    expect(await connections(pair.a.accountId)).toEqual([]);
  });

  it('the hand-off cookie opens no other route', async () => {
    const { value, csrf } = await press(await newCode(pair.a.users.owner));
    const names = (await import('@/lib/auth/cookies')).cookieNames();
    const routes: [string, string, () => Promise<Record<string, unknown>>][] = [
      ['GET', '/api/billing/subscription', () => import('@/app/api/billing/subscription/route')],
      ['GET', '/api/billing/invoices', () => import('@/app/api/billing/invoices/route')],
      ['POST', '/api/billing/checkout', () => import('@/app/api/billing/checkout/route')],
      ['GET', '/api/contacts/search?q=a', () => import('@/app/api/contacts/search/route')],
      ['GET', '/api/contacts/export', () => import('@/app/api/contacts/export/route')],
      ['GET', '/api/account/members', () => import('@/app/api/account/members/route')],
      ['GET', '/api/account/mobile-config', () => import('@/app/api/account/mobile-config/route')],
      ['GET', '/api/account/api-keys', () => import('@/app/api/account/api-keys/route')],
      ['GET', '/api/inbox/conversations', () => import('@/app/api/inbox/conversations/route')],
      ['GET', '/api/whatsapp/numbers', () => import('@/app/api/whatsapp/numbers/route')],
      ['GET', '/api/meta-ads/status', () => import('@/app/api/meta-ads/status/route')],
      ['POST', '/api/meta-ads/connect', () => import('@/app/api/meta-ads/connect/route')],
      ['POST', '/api/mobile/handoff', () => import('./route')],
    ];
    // By its own names (whatever the cookie's path), and passed off as a sign-in in a cookie or a header.
    const credentials: Record<string, string>[] = [
      { cookie: `bnx_handoff_api=${value}; bnx_handoff_page=${value}` }, { cookie: `${names.access}=${value}` }, { authorization: `Bearer ${value}` },
    ];
    for (const [method, path, load] of routes) for (const credential of credentials) {
      const handler = (await load())[method] as (request: Request) => Promise<Response>;
      const response = await callRoute(handler, new Request(`${FIXTURE_ORIGIN}${path}`, { method,
        headers: { ...credential, origin: FIXTURE_ORIGIN, 'x-csrf-token': csrf, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ purpose: 'meta_ads', accessToken: 'x' }) } : {}) }));
      expect(response.status, `${method} ${path} ${Object.keys(credential)[0]}`).toBe(401);
    }
  });

  it('a member reads and adds only their own rows in their own workspace, and never changes one', async () => {
    await newCode(pair.a.users.owner);
    const rows = (user: FixtureUser) => withTenant({ ...user.context, userId: user.userId }, (tx) =>
      tx.$queryRaw<{ account_id: string; user_id: string }[]>`SELECT account_id, user_id FROM mobile_handoffs`);
    const own = await rows(pair.a.users.owner);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((r) => r.account_id === pair.a.accountId && r.user_id === pair.a.users.owner.userId)).toBe(true);
    expect((await rows(pair.a.users.viewer))).toEqual([]);
    // Its own address only, with one of workspace A in the table.
    await newCode(pair.b.users.owner);
    expect(new Set((await rows(pair.b.users.owner)).map((r) => `${r.account_id} ${r.user_id}`))).toEqual(new Set([`${pair.b.accountId} ${pair.b.users.owner.userId}`]));

    const insert = (as: FixtureUser, accountId: string, userId: string) => withTenant({ ...as.context, userId: as.userId }, (tx) => tx.$executeRaw`
      INSERT INTO mobile_handoffs(account_id,user_id,session_id,purpose,code_hash,expires_at)
      VALUES(${accountId}::uuid,${userId}::uuid,${randomUUID()}::uuid,'meta_ads',${hashToken(randomUUID())},now())`);
    await expect(insert(pair.b.users.owner, pair.a.accountId, pair.b.users.owner.userId)).rejects.toThrow(/row-level security/);
    await expect(insert(pair.a.users.owner, pair.a.accountId, pair.a.users.admin.userId)).rejects.toThrow(/row-level security/);
    await expect(insert(pair.a.users.agent, pair.a.accountId, pair.a.users.agent.userId)).rejects.toThrow(/row-level security/);
    await expect(getPrisma().$executeRaw`UPDATE mobile_handoffs SET expires_at=now()`).rejects.toThrow(/permission denied/);
    await expect(getPrisma().$executeRaw`DELETE FROM mobile_handoffs`).rejects.toThrow(/permission denied/);
  });
});
