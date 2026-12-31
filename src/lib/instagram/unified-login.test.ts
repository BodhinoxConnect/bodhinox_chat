// Instagram API with Unified Login without a database. Meta's answers are
// documented-shape fixtures (Meta's Unified Login guides, read 2026-12-02; the
// live check confirms them). Covers: nothing runs while it is not configured; the
// admin, workspace, session and state are checked before any Meta call; the
// token only ever lives sealed in the pick cookie (bound to this flow, admin and
// workspace); the chosen account must be one Meta shared; every Meta call goes to
// graph.facebook.com; no token reaches a returned value, a URL we build for the
// browser, or a log line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const conn = vi.hoisted(() => ({
  saveConnection: vi.fn(), ownerOf: vi.fn(), asWorker: vi.fn(), requireEntitled: vi.fn(), requireRoomUnlessHeld: vi.fn(),
}));
vi.mock('./connection', async (original) => ({ ...(await original<typeof import('./connection')>()), ...conn }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: async () => [] }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: async () => [], $executeRaw: async () => 1 }),
}));

import { signInstagramState, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import {
  buildUnifiedLoginUrl, exchangeUnifiedCode, inspectUnifiedToken, listAssignedInstagramAccounts, scopesFromUnifiedPermissions,
} from './graph';
import { sealPick, signPageLoginState } from './page-login';
import {
  completeUnifiedLogin, connectUnifiedAccount, connectUnifiedAccounts, listUnifiedChoices, openUnifiedPick, readUnifiedState, sealUnifiedPick,
  signUnifiedState, startUnifiedLogin, UNIFIED_TTL_MS,
} from './unified-login';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';
const admin: InstagramActor = { accountId: ACCOUNT, userId: USER, role: 'admin' };
const APP_ID = '1659296118988721';
const SECRET = 'test-only-meta-primary';
const CONFIG = '111222333';
const PAGE_CONFIG = '444555666';
const NONCE = 'n'.repeat(32);
const SUAT = 'EAAG-test-only-system-user-token';
const IG_A = '17841400000000001';
const IG_B = '17841400000000002';
const PAGE = '1467100000000001';
const PAGE_TOKEN = 'EAAG-test-only-page-token';
const ALL = ['instagram_basic', 'instagram_manage_messages', 'instagram_manage_comments'];

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

function meta(options: {
  permissions?: string[]; accounts?: unknown[]; rawAccounts?: string; expiresAt?: number; pages?: unknown[]; pageSubscribe?: Response;
} = {}) {
  const accounts = options.accounts ?? [{ id: IG_A, username: 'shop' }];
  fetchMock.mockImplementation(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/me/accounts') && options.pages) return json({ data: options.pages });
    if (url.pathname.endsWith(`/${PAGE}/subscribed_apps`) && options.pageSubscribe) return options.pageSubscribe;
    if (url.pathname.endsWith('/oauth/access_token')) return json({ access_token: SUAT, token_type: 'bearer' });
    if (url.pathname.endsWith('/debug_token'))
      return json({ data: { is_valid: true, scopes: options.permissions ?? ALL, expires_at: options.expiresAt ?? 0 } });
    if (url.pathname.endsWith('/me/assigned_instagram_accounts'))
      return options.rawAccounts ? new Response(options.rawAccounts, { status: 200 }) : json({ data: accounts });
    if (url.pathname.endsWith('/me')) return json({ client_business_id: '998877', id: '1' });
    if (url.pathname.endsWith('/subscribed_apps')) return json({ success: true });
    return json({ error: { message: 'unexpected', code: 100 } }, 400);
  });
}

function enable(extra: Record<string, string> = {}) {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('META_APP_ID', APP_ID);
  vi.stubEnv('META_APP_SECRET_PRIMARY', SECRET);
  vi.stubEnv('INSTAGRAM_UNIFIED_CONFIG_ID', CONFIG);
  for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
}

const codeOf = (p: Promise<unknown> | (() => unknown)) => Promise.resolve().then(() => (typeof p === 'function' ? p() : p))
  .then(() => 'ok', (e: unknown) => (e instanceof InstagramError ? e.code : String(e)));
const goodState = (over: Partial<Parameters<typeof signUnifiedState>[1]> = {}) =>
  signUnifiedState(SECRET, { nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + UNIFIED_TTL_MS, configId: CONFIG, ...over });
const callback = (cookieState: string | null, over: { state?: string | null; code?: string | null } = {}, actor = admin) =>
  completeUnifiedLogin(actor, { state: over.state === undefined ? NONCE : over.state, cookieState, code: over.code === undefined ? 'code-1' : over.code });
const pickFor = (over: Partial<Parameters<typeof sealUnifiedPick>[0]> = {}) => sealUnifiedPick({
  accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + UNIFIED_TTL_MS, token: SUAT, tokenExpiresAt: null,
  scopes: ['instagram_business_basic', 'instagram_business_manage_messages'], clientBusinessId: '998877', configId: CONFIG,
  accounts: [{ id: IG_A, username: 'shop' }, { id: IG_B, username: 'shop2' }], ...over,
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', '');
  for (const fn of Object.values(conn)) fn.mockReset();
  conn.ownerOf.mockResolvedValue(null);
  conn.asWorker.mockImplementation(async (_account: string, work: (tx: unknown) => unknown) => work({}));
  conn.requireEntitled.mockResolvedValue(undefined);
  conn.requireRoomUnlessHeld.mockResolvedValue(undefined);
  conn.saveConnection.mockResolvedValue('44444444-4444-4444-8444-444444444444');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Graph calls', () => {
  it('builds the Facebook Login for Business URL with the configuration, the state and prompt=login, and no secret', () => {
    const url = new URL(buildUnifiedLoginUrl({ appId: APP_ID, redirectUri: 'https://app.example.test/api/instagram/unified/callback' },
      { state: NONCE, configId: CONFIG }));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/dialog/oauth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: APP_ID, config_id: CONFIG, redirect_uri: 'https://app.example.test/api/instagram/unified/callback',
      response_type: 'code', prompt: 'login', state: NONCE,
    });
    expect(() => buildUnifiedLoginUrl({ appId: APP_ID, redirectUri: 'x' }, { state: 'short', configId: CONFIG })).toThrow();
    expect(() => buildUnifiedLoginUrl({ appId: APP_ID, redirectUri: 'x' }, { state: NONCE, configId: '1&x=2' })).toThrow();
  });

  it('exchanges the code on graph.facebook.com with the Meta app id and secret', async () => {
    meta();
    const token = await exchangeUnifiedCode({ appId: APP_ID, appSecret: SECRET, redirectUri: 'https://app.example.test/cb' }, 'code-1');
    expect(token.accessToken).toBe(SUAT);
    expect(token.expiresInSeconds).toBeNull();
    const url = new URL(urls()[0]);
    expect(url.host).toBe('graph.facebook.com');
    expect(url.pathname).toBe('/v27.0/oauth/access_token');
    expect(url.searchParams.get('client_id')).toBe(APP_ID);
    expect(url.searchParams.get('code')).toBe('code-1');
  });

  it('keeps big Instagram ids exact and drops malformed or repeated rows', async () => {
    meta({ rawAccounts: `{"data":[{"id":17841499999999999123,"username":"big"},{"id":"abc"},{"id":"${IG_A}","username":"a"},{"id":"${IG_A}"}]}` });
    expect(await listAssignedInstagramAccounts(SUAT)).toEqual([{ id: '17841499999999999123', username: 'big' }, { id: IG_A, username: 'a' }]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain(SUAT);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SUAT}`);
  });

  it('reads the permissions and a never-expiring token from debug_token, with the app token as the bearer', async () => {
    meta();
    expect(await inspectUnifiedToken({ appId: APP_ID, appSecret: SECRET }, SUAT)).toEqual({ permissions: ALL, expiresAt: null });
    meta({ expiresAt: 2_000_000_000 });
    expect((await inspectUnifiedToken({ appId: APP_ID, appSecret: SECRET }, SUAT)).expiresAt?.getTime()).toBe(2_000_000_000_000);
  });

  it('records Facebook permission names as the Instagram scopes every feature gate reads', () => {
    expect(scopesFromUnifiedPermissions(ALL)).toEqual([
      'instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments',
    ]);
    expect(scopesFromUnifiedPermissions(['instagram_basic', 'instagram_manage_messages'])).toEqual([
      'instagram_business_basic', 'instagram_business_manage_messages',
    ]);
    expect(scopesFromUnifiedPermissions(['instagram_basic', 'instagram_manage_comments'])).toEqual([]);
    expect(scopesFromUnifiedPermissions([])).toEqual([]);
    // v3.3-d
    expect(scopesFromUnifiedPermissions([...ALL, 'instagram_content_publish'])).toEqual([...scopesFromUnifiedPermissions(ALL), 'instagram_business_content_publish']);
    expect(scopesFromUnifiedPermissions(['instagram_basic', 'instagram_content_publish'])).toEqual([]);
  });
});

describe('gating', () => {
  it('refuses every step while Unified Login is not configured, before any Meta call', async () => {
    expect(await codeOf(startUnifiedLogin(admin))).toBe('instagram_not_enabled');
    expect(await codeOf(callback(goodState()))).toBe('instagram_not_enabled');
    expect(await codeOf(() => listUnifiedChoices(admin, pickFor()))).toBe('instagram_not_enabled');
    expect(await codeOf(connectUnifiedAccount(admin, { pickCookie: pickFor(), instagramUserId: IG_A }))).toBe('instagram_not_enabled');
    expect(await codeOf(connectUnifiedAccounts(admin, { pickCookie: pickFor(), instagramUserIds: [IG_A] }))).toBe('instagram_not_enabled');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses members and agents at every step', async () => {
    enable();
    for (const role of ['agent', 'viewer'] as const) {
      const actor: InstagramActor = { ...admin, role };
      expect(await codeOf(startUnifiedLogin(actor))).toBe('forbidden');
      expect(await codeOf(callback(goodState(), {}, actor))).toBe('forbidden');
      expect(await codeOf(() => listUnifiedChoices(actor, pickFor()))).toBe('forbidden');
      expect(await codeOf(connectUnifiedAccount(actor, { pickCookie: pickFor(), instagramUserId: IG_A }))).toBe('forbidden');
      expect(await codeOf(connectUnifiedAccounts(actor, { pickCookie: pickFor(), instagramUserIds: [IG_A] }))).toBe('forbidden');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('start', () => {
  it('opens the main configuration, or the Page workaround only when it is set', async () => {
    enable();
    const start = await startUnifiedLogin(admin);
    const url = new URL(start.url);
    expect(url.searchParams.get('config_id')).toBe(CONFIG);
    expect(readUnifiedState(SECRET, start.stateCookie)).toMatchObject({ accountId: ACCOUNT, userId: USER, configId: CONFIG });
    expect(start.url).not.toContain(SECRET);
    expect(await codeOf(startUnifiedLogin(admin, { page: true }))).toBe('invalid_request');

    vi.stubEnv('INSTAGRAM_UNIFIED_PAGE_CONFIG_ID', PAGE_CONFIG);
    const page = await startUnifiedLogin(admin, { page: true });
    expect(new URL(page.url).searchParams.get('config_id')).toBe(PAGE_CONFIG);
    expect(conn.requireEntitled).toHaveBeenCalledWith(ACCOUNT);
  });
});

describe('callback', () => {
  beforeEach(() => enable());

  it('checks the state before any Meta call: missing, tampered, expired, another admin, another workspace, another flow', async () => {
    meta();
    const cases: [string | null, { state?: string | null }][] = [
      [null, {}],
      [goodState(), { state: 'x'.repeat(32) }],
      [goodState(), { state: null }],
      [`${goodState()}x`, {}],
      [goodState({ expiresAt: Date.now() - 1 }), {}],
      [goodState({ userId: OTHER }), {}],
      [goodState({ accountId: OTHER }), {}],
      [goodState({ configId: '999' }), {}],
      [signUnifiedState('test-only-wrong-secret', { nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, configId: CONFIG }), {}],
      // An Instagram Login or Page login state never satisfies this flow (separate key purpose).
      [signInstagramState(SECRET, { nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, comments: false }), {}],
      [signPageLoginState(SECRET, { nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000 }), {}],
    ];
    for (const [cookie, over] of cases) expect(await codeOf(callback(cookie, over))).toBe('state_mismatch');
    expect(await codeOf(callback(goodState(), { code: 'bad code!' }))).toBe('invalid_request');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(conn.saveConnection).not.toHaveBeenCalled();
  });

  it('connects the one shared account as unified: subscribed on graph.facebook.com, business and configuration kept', async () => {
    meta();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outcome = await callback(goodState());
    expect(outcome).toEqual({ instagramAccountId: '44444444-4444-4444-8444-444444444444' });
    expect(urls().every((url) => new URL(url).host === 'graph.facebook.com')).toBe(true);
    const subscribeUrl = new URL(urls().find((url) => url.includes('/subscribed_apps'))!);
    expect(subscribeUrl.pathname).toBe(`/v27.0/${IG_A}/subscribed_apps`);
    expect(subscribeUrl.searchParams.get('subscribed_fields')).toBe('messages,messaging_postbacks,comments,live_comments');
    const saved = conn.saveConnection.mock.calls[0][1];
    expect(saved).toMatchObject({
      kind: 'unified', token: SUAT, clientBusinessId: '998877', configId: CONFIG, status: 'active', subscribed: true,
      facebookPageId: null, me: { userId: IG_A, username: 'shop', name: null },
      scopes: ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'],
    });
    // A never-expiring token is stored far in the future, never as already expired.
    expect(saved.expiresAt.getTime()).toBeGreaterThan(Date.now() + 5 * 365 * 24 * 3600_000);
    expect(JSON.stringify(outcome)).not.toContain(SUAT);
    expect(log).not.toHaveBeenCalled();
  });

  it("also subscribes the linked Facebook Page (feed, with the Page's token) when the login shared it", async () => {
    meta({ pages: [
      { id: '1467100000000009', name: 'Other', access_token: 'EAAG-test-only-other', instagram_business_account: { id: IG_B } },
      { id: PAGE, name: 'Shop', access_token: PAGE_TOKEN, instagram_business_account: { id: IG_A, username: 'shop' } },
    ] });
    await callback(goodState());
    const pageCall = fetchMock.mock.calls.find(([url, init]) => String(url).includes(`/${PAGE}/subscribed_apps`)
      && (init as RequestInit).method === 'POST') as [string, RequestInit];
    expect(pageCall[1].method).toBe('POST');
    expect(new URL(pageCall[0]).searchParams.get('subscribed_fields')).toBe('feed');
    expect((pageCall[1].headers as Record<string, string>).Authorization).toBe(`Bearer ${PAGE_TOKEN}`);
    expect(urls().some((url) => url.includes('1467100000000009/subscribed_apps'))).toBe(false);
    const saved = conn.saveConnection.mock.calls[0][1];
    expect(saved.facebookPageId).toBe(PAGE);
    expect(JSON.stringify(saved)).not.toContain(PAGE_TOKEN);
    // A failed save releases both subscriptions.
    fetchMock.mockClear();
    await saved.release();
    const released = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'DELETE').map(([url]) => new URL(String(url)).pathname.replace(/^\/v\d+\.0/, ''));
    expect(released).toEqual([`/${IG_A}/subscribed_apps`, `/${PAGE}/subscribed_apps`]);
  });

  it('gives both subscriptions up under the Page lock it still holds when the save is refused, and passes the reason on', async () => {
    meta({ pages: [{ id: PAGE, access_token: PAGE_TOKEN, instagram_business_account: { id: IG_A } }] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    conn.saveConnection.mockImplementation(async (_actor: unknown, input: { release: () => Promise<void> }) => { await input.release(); throw new InstagramError('limit_reached'); });
    expect(await codeOf(callback(goodState()))).toBe('limit_reached');
    const released = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'DELETE').map(([url]) => new URL(String(url)).pathname.replace(/^\/v\d+\.0/, ''));
    expect(released).toEqual([`/${IG_A}/subscribed_apps`, `/${PAGE}/subscribed_apps`]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('connect_failed');
  });

  it('connects without a Page when none linked to the account was shared, and fails cleanly when the Page refuses', async () => {
    meta({ pages: [] });
    await callback(goodState());
    expect(conn.saveConnection.mock.calls[0][1].facebookPageId).toBeNull();

    conn.saveConnection.mockClear();
    meta({
      pages: [{ id: PAGE, access_token: PAGE_TOKEN, instagram_business_account: { id: IG_A } }],
      pageSubscribe: json({ error: { message: `detail ${PAGE_TOKEN}`, code: 2 } }, 500),
    });
    const error = await callback(goodState()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InstagramError);
    expect(JSON.stringify(error)).not.toContain(PAGE_TOKEN);
    expect(conn.saveConnection).not.toHaveBeenCalled();
    // The Instagram subscription made a moment earlier is undone.
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes(`/${IG_A}/subscribed_apps`) && (init as RequestInit).method === 'DELETE')).toBe(true);
  });

  it('keeps the subscription of an account this workspace already holds when signing in again fails at the Page', async () => {
    conn.ownerOf.mockResolvedValue(ACCOUNT);
    meta({
      pages: [{ id: PAGE, access_token: PAGE_TOKEN, instagram_business_account: { id: IG_A } }],
      pageSubscribe: json({ error: { message: 'x', code: 2 } }, 500),
    });
    await expect(callback(goodState())).rejects.toBeInstanceOf(InstagramError);
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit).method === 'DELETE')).toBe(false);
  });

  it('keeps the subscription when the account was connected meanwhile, or when that cannot be told, and this attempt fails at the Page', async () => {
    for (const later of [() => Promise.resolve(ACCOUNT), () => Promise.resolve(OTHER), () => Promise.reject(new Error('no connection'))]) {
      conn.ownerOf.mockReset().mockResolvedValueOnce(null).mockImplementationOnce(later);
      meta({
        pages: [{ id: PAGE, access_token: PAGE_TOKEN, instagram_business_account: { id: IG_A } }],
        pageSubscribe: json({ error: { message: 'x', code: 2 } }, 500),
      });
      expect(await codeOf(callback(goodState()))).toBe('meta_error');
      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit).method === 'DELETE')).toBe(false);
    }
  });

  it('seals the token and the shared accounts for a choice when several were shared', async () => {
    meta({ accounts: [{ id: IG_A, username: 'shop' }, { id: IG_B, username: 'shop2' }] });
    const outcome = await callback(goodState());
    expect('pickCookie' in outcome).toBe(true);
    const cookie = (outcome as { pickCookie: string }).pickCookie;
    expect(cookie).not.toContain(SUAT);
    expect(listUnifiedChoices(admin, cookie)).toEqual([{ instagramUserId: IG_A, username: 'shop' }, { instagramUserId: IG_B, username: 'shop2' }]);
    expect(conn.saveConnection).not.toHaveBeenCalled();
    expect(urls().some((url) => url.includes('/subscribed_apps'))).toBe(false);
  });

  it('answers permission missing when no account was shared or messaging was not granted', async () => {
    meta({ accounts: [] });
    expect(await codeOf(callback(goodState()))).toBe('instagram_permission_missing');
    meta({ permissions: ['instagram_basic'] });
    expect(await codeOf(callback(goodState()))).toBe('instagram_permission_missing');
    expect(conn.saveConnection).not.toHaveBeenCalled();
  });

  it('refuses an account another workspace holds, and a full plan, before subscribing', async () => {
    meta();
    conn.ownerOf.mockResolvedValue(OTHER);
    expect(await codeOf(callback(goodState()))).toBe('account_in_use');
    conn.ownerOf.mockResolvedValue(null);
    const { PlanLimitError } = await import('@/lib/billing/entitlements');
    conn.requireRoomUnlessHeld.mockRejectedValue(new PlanLimitError('instagram_accounts'));
    expect(await codeOf(callback(goodState()))).toBe('limit_reached');
    expect(urls().some((url) => url.includes('/subscribed_apps'))).toBe(false);
    expect(conn.saveConnection).not.toHaveBeenCalled();
  });

  it('maps a rejected exchange to a fixed code without Meta text or the token', async () => {
    fetchMock.mockResolvedValue(json({ error: { message: `secret detail ${SUAT}`, code: 190 } }, 400));
    const error = await callback(goodState()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InstagramError);
    expect((error as InstagramError).code).toBe('instagram_token_invalid');
    expect(String((error as Error).message)).not.toContain('secret detail');
  });

  it('logs each outcome with its step and Meta error ids, never the token, ids, usernames or Meta text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lines = () => warn.mock.calls.map((call) => call.join(' '));
    fetchMock.mockResolvedValue(json({ error: { message: `secret detail ${SUAT}`, code: 190, error_subcode: 463, fbtrace_id: 'Trace1' } }, 400));
    await callback(goodState()).catch(() => undefined);
    expect(lines().at(-1)).toContain('unified login_failed');
    expect(lines().at(-1)).toContain('"step":"code_exchange"');
    expect(lines().at(-1)).toContain('"metaCode":190');
    expect(lines().at(-1)).toContain('"fbtraceId":"Trace1"');

    meta({ accounts: [] });
    await callback(goodState()).catch(() => undefined);
    expect(lines().at(-1)).toContain('"step":"shared_accounts"');
    expect(lines().at(-1)).toContain('"sharedAccounts":0');

    meta();
    await callback(goodState());
    expect(lines().some((line) => line.includes('unified connect_ok'))).toBe(true);
    for (const line of lines()) {
      expect(line).not.toContain(SUAT);
      expect(line).not.toContain('secret detail');
      expect(line).not.toContain(IG_A);
      expect(line).not.toContain(ACCOUNT);
    }
  });
});

describe('choice', () => {
  beforeEach(() => enable());

  it('connects only an account Meta shared in this login, as this admin and workspace', async () => {
    meta();
    expect(await codeOf(connectUnifiedAccount(admin, { pickCookie: pickFor(), instagramUserId: '17841400000000999' }))).toBe('not_found');
    expect(await codeOf(connectUnifiedAccount(admin, { pickCookie: pickFor(), instagramUserId: 'x1' }))).toBe('invalid_request');
    expect(await connectUnifiedAccount(admin, { pickCookie: pickFor(), instagramUserId: IG_B }))
      .toEqual({ instagramAccountId: '44444444-4444-4444-8444-444444444444' });
    expect(conn.saveConnection.mock.calls[0][1]).toMatchObject({ kind: 'unified', me: { userId: IG_B }, token: SUAT });
  });

  it('refuses a pick cookie that is missing, expired, tampered, someone else\'s or the Page login\'s', async () => {
    const pageLoginPick = sealPick({ accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, userToken: SUAT, scopes: [] });
    const sealed = pickFor();
    const middle = Math.floor(sealed.length / 2);
    const tampered = `${sealed.slice(0, middle)}${sealed[middle] === '0' ? '1' : '0'}${sealed.slice(middle + 1)}`;
    for (const cookie of [null, pickFor({ expiresAt: Date.now() - 1 }), tampered, pickFor({ accountId: OTHER }),
      pickFor({ userId: OTHER }), pageLoginPick]) {
      expect(openUnifiedPick(admin, cookie)).toBeNull();
      expect(await codeOf(connectUnifiedAccount(admin, { pickCookie: cookie, instagramUserId: IG_A }))).toBe('state_mismatch');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('several at once (v3.3-c)', () => {
  const IG_C = '17841400000000003';
  const ROW = '44444444-4444-4444-8444-444444444444';
  const three = () => pickFor({ accounts: [{ id: IG_A, username: 'a' }, { id: IG_B, username: 'b' }, { id: IG_C, username: 'c' }] });
  const many = (instagramUserIds: string[], pickCookie: string | null = three()) => connectUnifiedAccounts(admin, { pickCookie, instagramUserIds });
  const connected = (instagramUserId: string) => ({ instagramUserId, ok: true, instagramAccountId: ROW });
  beforeEach(() => { enable(); meta(); });
  afterEach(() => { vi.useRealTimers(); });

  it('connects each one in the order they were listed, and answers no token', async () => {
    const results = await many([IG_C, IG_A]);
    expect(results).toEqual([connected(IG_A), connected(IG_C)]);
    expect(conn.saveConnection.mock.calls.map((call) => call[1].me.userId)).toEqual([IG_A, IG_C]);
    expect(JSON.stringify(results)).not.toContain(SUAT);
  });

  it('refuses the whole request before any Meta call: an id Meta did not share, a repeated or malformed id, none, too many, no sign-in', async () => {
    expect(await codeOf(many([IG_A, '17841400000000999']))).toBe('not_found');
    for (const ids of [[IG_A, IG_A], [IG_A, 'x1'], [], Array.from({ length: 21 }, (_, i) => String(100 + i))])
      expect(await codeOf(many(ids))).toBe('invalid_request');
    for (const cookie of [null, pickFor({ expiresAt: Date.now() - 1 }), pickFor({ accountId: OTHER }), pickFor({ userId: OTHER })])
      expect(await codeOf(many([IG_A], cookie))).toBe('state_mismatch');
    const { PlanLimitError } = await import('@/lib/billing/entitlements');
    conn.requireEntitled.mockRejectedValue(new PlanLimitError('instagram'));
    await expect(many([IG_A])).rejects.toBeInstanceOf(PlanLimitError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(conn.saveConnection).not.toHaveBeenCalled();
  });

  it('a failure in the middle keeps the others, with a fixed code and no text in the answer or the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => (String(url).includes(`/${IG_B}/subscribed_apps`)
      ? json({ error: { message: `secret detail ${SUAT}`, code: 2 } }, 500) : answer(url, init)));
    expect(await many([IG_A, IG_B, IG_C])).toEqual([connected(IG_A), { instagramUserId: IG_B, ok: false, code: 'meta_error' }, connected(IG_C)]);

    conn.ownerOf.mockImplementation(async (_account: string, id: string) => (id === IG_B ? OTHER : null));
    conn.saveConnection.mockRejectedValueOnce(new Error(`database detail ${IG_A}`));
    expect(await many([IG_A, IG_B, IG_C])).toEqual([
      { instagramUserId: IG_A, ok: false, code: 'meta_error' }, { instagramUserId: IG_B, ok: false, code: 'account_in_use' }, connected(IG_C),
    ]);
    const lines = warn.mock.calls.flat().join(' ');
    expect(lines).toContain('"step":"unexpected"');
    expect(lines).not.toMatch(/detail|EAAG|1784140/);
  });

  it('on a full plan refuses the new accounts without a Meta call and still reconnects one it holds', async () => {
    const { PlanLimitError } = await import('@/lib/billing/entitlements');
    conn.requireRoomUnlessHeld.mockImplementation(async (_tx: unknown, _account: string, id: string) => {
      if (id !== IG_C) throw new PlanLimitError('instagram_accounts');
    });
    expect(await many([IG_A, IG_B, IG_C])).toEqual([
      { instagramUserId: IG_A, ok: false, code: 'limit_reached' }, { instagramUserId: IG_B, ok: false, code: 'limit_reached' }, connected(IG_C),
    ]);
    expect(urls().some((url) => url.includes(IG_A) || url.includes(IG_B))).toBe(false);
  });

  it('starts no further account after 60 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const cookie = three();
    conn.saveConnection.mockImplementation(async () => { vi.setSystemTime(Date.now() + 30_000); return ROW; });
    expect(await many([IG_A, IG_B, IG_C], cookie)).toEqual([connected(IG_A), connected(IG_B), { instagramUserId: IG_C, ok: false, code: 'not_tried' }]);
    expect(urls().some((url) => url.includes(IG_C))).toBe(false);
  });
});
