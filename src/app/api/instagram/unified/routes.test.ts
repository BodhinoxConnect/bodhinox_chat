// The /api/instagram/unified routes (Instagram API with Unified Login). Until
// INSTAGRAM_UNIFIED_CONFIG_ID is configured every route answers the fixed 503 (or a
// redirect with a fixed code) before any session or Meta work; then session,
// Origin/CSRF, admin role, demo refusal, rate limit and strict bodies. The callback
// checks the state before any exchange (unified-login.test.ts), never puts a token
// or Meta text in the URL, and the sealed token only ever travels in an httpOnly
// cookie scoped to /api/instagram/unified.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const IG_ID = '17841400000000001';
const IG_ROW = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'admin', signedIn: true, mutationOk: true, sessions: 0, cookies: {} as Record<string, string>, calls: [] as unknown[][],
  fail: null as unknown, results: [] as unknown[], demo: false, outcome: { pickCookie: 'sealed-pick' } as Record<string, string>,
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin');
  },
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (h.cookies[name] ? { value: h.cookies[name] } : undefined) }),
}));
vi.mock('@/lib/platform/demo', async (original) => ({
  ...(await original<typeof import('@/lib/platform/demo')>()),
  isDemoWorkspace: async () => h.demo,
}));
vi.mock('@/lib/instagram/unified-login', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/unified-login')>()),
  startUnifiedLogin: async (actor: unknown, options: unknown) => {
    if (h.fail) throw h.fail;
    h.calls.push(['start', actor, options]);
    return { url: 'https://www.facebook.com/dialog/oauth?config_id=1', stateCookie: 'signed-state' };
  },
  completeUnifiedLogin: async (_actor: unknown, input: unknown) => {
    if (h.fail) throw h.fail;
    h.calls.push(['complete', input]);
    return h.outcome;
  },
  listUnifiedChoices: (_actor: unknown, pick: string | null) => {
    if (h.fail) throw h.fail;
    h.calls.push(['accounts', pick]);
    return [{ instagramUserId: IG_ID, username: 'shop' }];
  },
  connectUnifiedAccount: async (_actor: unknown, input: unknown) => {
    if (h.fail) throw h.fail;
    h.calls.push(['connect', input]);
    return { instagramAccountId: IG_ROW };
  },
  connectUnifiedAccounts: async (_actor: unknown, input: unknown) => {
    if (h.fail) throw h.fail;
    h.calls.push(['connectMany', input]);
    return h.results;
  },
}));

import { cookieNames } from '@/lib/auth/cookies';
import { InstagramError } from '@/lib/instagram/errors';
import { signUnifiedState } from '@/lib/instagram/unified-login';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { POST as accounts } from './accounts/route';
import { GET as callback } from './callback/route';
import { POST as connect } from './connect/route';
import { POST as start } from './start/route';

const req = (path: string, method = 'POST', body?: unknown) =>
  new Request(`https://app.example.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const codeFor = (r: Response) => new URL(r.headers.get('location')!).searchParams.get('code');

const NONCE = 'n'.repeat(43);
/** Written cookies; never a session one. */
function cookiesOf(res: Response): string[] {
  const cookies = res.headers.getSetCookie();
  for (const name of Object.values(cookieNames())) expect(cookies.join()).not.toContain(name);
  return cookies;
}
const pending = (over = {}) => signUnifiedState('test-only-meta-secret', {
  nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, configId: '111222333', ...over,
});

function enable() {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('META_APP_ID', '1659296118988721');
  vi.stubEnv('META_APP_SECRET_PRIMARY', 'test-only-meta-secret');
  vi.stubEnv('INSTAGRAM_UNIFIED_CONFIG_ID', '111222333');
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', '');
  Object.assign(h, {
    role: 'admin', signedIn: true, mutationOk: true, sessions: 0, cookies: {}, calls: [], fail: null, demo: false,
    outcome: { pickCookie: 'sealed-pick' },
  });
  __resetRateLimitForTests();
});

describe('while Unified Login is not configured', () => {
  it('answers the fixed 503 before any session work, and the callback redirects with a fixed code', async () => {
    enable();
    vi.stubEnv('INSTAGRAM_UNIFIED_CONFIG_ID', '');
    for (const [route, body] of [[start, {}], [accounts, {}], [connect, { instagramUserId: IG_ID }]] as const) {
      const res = await route(req('/api/instagram/unified/x', 'POST', body));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('instagram_not_enabled');
    }
    const res = await callback(req('/api/instagram/unified/callback?code=abc&state=s', 'GET'));
    expect(res.status).toBe(303);
    expect(codeFor(res)).toBe('instagram_not_enabled');
    expect(h.sessions).toBe(0);
    expect(h.calls).toEqual([]);
  });
});

describe('when configured', () => {
  beforeEach(enable);

  it.each([['start', start, {}], ['accounts', accounts, {}], ['connect', connect, { instagramUserId: IG_ID }]] as const)(
    '%s needs a session, a valid Origin/CSRF proof and the admin role', async (_name, route, body) => {
      h.signedIn = false;
      expect((await route(req('/api/instagram/unified/x', 'POST', body))).status).toBe(401);
      h.signedIn = true;
      h.mutationOk = false;
      expect((await route(req('/api/instagram/unified/x', 'POST', body))).status).toBe(403);
      h.mutationOk = true;
      for (const role of ['member', 'agent']) {
        h.role = role;
        expect((await route(req('/api/instagram/unified/x', 'POST', body))).status).toBe(403);
      }
      expect(h.calls).toEqual([]);
    });

  it.each([['start', start, {}], ['connect', connect, { instagramUserId: IG_ID }]] as const)(
    '%s refuses the demo workspace before any Meta call (403 demo_workspace)', async (_name, route, body) => {
      h.demo = true;
      const res = await route(req('/api/instagram/unified/x', 'POST', body));
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('demo_workspace');
      expect(h.calls).toEqual([]);
    });

  it('start answers the Facebook URL for this workspace and sets an httpOnly Lax state cookie scoped to its path', async () => {
    const res = await start(req('/api/instagram/unified/start', 'POST', {}));
    expect(res.status).toBe(200);
    expect((await res.json()).url).toMatch(/^https:\/\/www\.facebook\.com\//);
    expect(h.calls[0]).toEqual(['start', { accountId: ACCOUNT, userId: USER, role: 'admin' }, { page: false }]);
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toContain('bx_ig_un_state=signed-state');
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toContain('Path=/api/instagram/unified');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    await start(req('/api/instagram/unified/start', 'POST', { page: true }));
    expect(h.calls[1][2]).toEqual({ page: true });
    for (const body of [{ extra: 1 }, { page: 'yes' }, { configId: '999' }])
      expect((await start(req('/api/instagram/unified/start', 'POST', body))).status).toBe(400);
  });

  it('callback connects one shared account, or seals the choice for several, with secrets kept out of the URL', async () => {
    const cookieState = pending();
    h.cookies.bx_ig_un_state = cookieState;
    const res = await callback(req(`/api/instagram/unified/callback?code=abc&state=${NONCE}`, 'GET'));
    expect(res.status).toBe(303);
    const target = new URL(res.headers.get('location')!);
    expect(target.pathname).toBe('/settings');
    expect(target.searchParams.get('instagram_unified')).toBe('select');
    expect(target.search).not.toContain('sealed-pick');
    expect(target.search).not.toContain('abc');
    expect(h.calls[0]).toEqual(['complete', { state: NONCE, cookieState, code: 'abc' }]);
    const cookies = res.headers.getSetCookie();
    const pick = cookies.find((c) => c.startsWith('bx_ig_un_pick='))!;
    expect(pick).toContain('sealed-pick');
    expect(pick).toMatch(/HttpOnly/i);
    expect(pick).toContain('Path=/api/instagram/unified');
    expect(cookies.find((c) => c.startsWith('bx_ig_un_state='))).toMatch(/Max-Age=0/i);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');

    h.outcome = { instagramAccountId: IG_ROW };
    const one = await callback(req('/api/instagram/unified/callback?code=abc&state=nonce', 'GET'));
    expect(new URL(one.headers.get('location')!).searchParams.get('instagram')).toBe('connected');
    expect(one.headers.getSetCookie().some((c) => c.startsWith('bx_ig_un_pick='))).toBe(false);
  });

  it('callback ends only the sign-in this admin started (fix-c)', async () => {
    const visit = async (query: string) => cookiesOf(await callback(req(`/api/instagram/unified/callback?${query}`, 'GET')));
    h.cookies.bx_ig_un_state = pending();
    // Opened by any other site: the sign-in under way stays.
    expect(await visit('error=access_denied')).toEqual([]);
    expect(await visit('error=access_denied&state=made-up')).toEqual([]);
    h.fail = new InstagramError('state_mismatch');
    expect(await visit('code=abc&state=made-up')).toEqual([]);
    const ended = [expect.stringMatching(/^bx_ig_un_state=;.*Max-Age=0/i)];
    expect(await visit(`code=abc&state=${NONCE}`)).toEqual(ended);
    expect(await visit(`error=access_denied&state=${NONCE}`)).toEqual(ended);
    h.cookies.bx_ig_un_state = pending({ accountId: USER });
    expect(await visit(`error=access_denied&state=${NONCE}`)).toEqual([]);
    h.cookies.bx_ig_un_state = pending();
    h.role = 'agent';
    expect(await visit(`code=abc&state=${NONCE}`)).toEqual([]);
    h.signedIn = false;
    expect(await visit(`code=abc&state=${NONCE}`)).toEqual([]);
    vi.stubEnv('INSTAGRAM_ENABLED', '');
    expect(await visit(`code=abc&state=${NONCE}`)).toEqual([]);
  });

  it('callback redirects with fixed codes for sign-out, role, decline and failures, and logs no token', async () => {
    h.signedIn = false;
    expect(codeFor(await callback(req('/api/instagram/unified/callback', 'GET')))).toBe('signed_out');
    h.signedIn = true;
    h.role = 'member';
    expect(codeFor(await callback(req('/api/instagram/unified/callback', 'GET')))).toBe('forbidden');
    h.role = 'admin';
    expect(codeFor(await callback(req('/api/instagram/unified/callback?error=access_denied', 'GET')))).toBe('denied');
    for (const code of ['state_mismatch', 'instagram_permission_missing', 'account_in_use', 'limit_reached'] as const) {
      h.fail = new InstagramError(code);
      expect(codeFor(await callback(req('/api/instagram/unified/callback?code=a&state=b', 'GET')))).toBe(code);
    }
    h.fail = new Error('EAAG-leak should never appear');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = await callback(req('/api/instagram/unified/callback?code=a&state=b', 'GET'));
    expect(codeFor(failed)).toBe('save_failed');
    expect(failed.headers.get('location')).not.toContain('EAAG');
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('EAAG');
    expect(failed.headers.getSetCookie().some((c) => c.startsWith('bx_ig_un_pick=') && !/Max-Age=0/i.test(c))).toBe(false);
  });

  it('accounts returns ids and usernames read through the sealed cookie, never a token', async () => {
    h.cookies.bx_ig_un_pick = 'sealed-pick';
    const res = await accounts(req('/api/instagram/unified/accounts', 'POST', {}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accounts: [{ instagramUserId: IG_ID, username: 'shop' }] });
    expect(h.calls[0]).toEqual(['accounts', 'sealed-pick']);
    h.fail = new InstagramError('state_mismatch');
    expect((await accounts(req('/api/instagram/unified/accounts', 'POST', {}))).status).toBe(400);
  });

  it('connect takes only an Instagram user id, clears the sealed cookie and answers fixed errors', async () => {
    h.cookies.bx_ig_un_pick = 'sealed-pick';
    const res = await connect(req('/api/instagram/unified/connect', 'POST', { instagramUserId: IG_ID }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ instagramAccountId: IG_ROW });
    expect(h.calls[0]).toEqual(['connect', { pickCookie: 'sealed-pick', instagramUserId: IG_ID }]);
    expect(res.headers.get('set-cookie')).toMatch(/bx_ig_un_pick=;.*Max-Age=0/i);
    for (const body of [{}, { instagramUserId: 'abc' }, { instagramUserId: IG_ID, token: 'EAAG-x' }, { instagramUserId: IG_ID, accountId: ACCOUNT }])
      expect((await connect(req('/api/instagram/unified/connect', 'POST', body))).status).toBe(400);
    h.fail = new InstagramError('account_in_use');
    const taken = await connect(req('/api/instagram/unified/connect', 'POST', { instagramUserId: IG_ID }));
    expect(taken.status).toBe(409);
    expect((await taken.json()).error).toBe('account_in_use');
  });
});

describe('connect with several ids (v3.3-c)', () => {
  const IG_ID2 = '17841400000000002';
  const several = { instagramUserIds: [IG_ID, IG_ID2] };
  const post = (body: unknown = several) => connect(req('/api/instagram/unified/connect', 'POST', body));
  const okRow = { instagramUserId: IG_ID, ok: true, instagramAccountId: IG_ROW };
  beforeEach(() => {
    enable();
    vi.stubEnv('IG_MULTI_CONNECT_ENABLED', 'true');
    h.cookies.bx_ig_un_pick = 'sealed-pick';
    h.results = [okRow];
  });

  it('is refused with 400 while the switch is off, and the old body works either way', async () => {
    expect((await post({ instagramUserId: IG_ID })).status).toBe(200);
    vi.stubEnv('IG_MULTI_CONNECT_ENABLED', '');
    expect((await post()).status).toBe(400);
    expect((await post({ instagramUserId: IG_ID })).status).toBe(200);
    expect(h.calls.map(([name]) => name)).toEqual(['connect', 'connect']);
  });

  it('needs a session, a valid Origin/CSRF proof, the admin role and a real workspace', async () => {
    h.signedIn = false;
    expect((await post()).status).toBe(401);
    h.signedIn = true;
    h.mutationOk = false;
    expect((await post()).status).toBe(403);
    h.mutationOk = true;
    h.role = 'agent';
    expect((await post()).status).toBe(403);
    h.role = 'admin';
    h.demo = true;
    expect((await (await post()).json()).code).toBe('demo_workspace');
    expect(h.calls).toEqual([]);
  });

  it('takes 1 to 20 different numeric ids and nothing else', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1000 + i));
    for (const body of [{ instagramUserIds: [] }, { instagramUserIds: ids(21) }, { instagramUserIds: [IG_ID, IG_ID] }, { instagramUserIds: ['abc'] },
      { instagramUserIds: IG_ID }, { ...several, instagramUserId: IG_ID }, { ...several, token: 'EAAG-x' }])
      expect((await post(body)).status).toBe(400);
    expect(h.calls).toEqual([]);
    expect((await post({ instagramUserIds: ids(20) })).status).toBe(200);
  });

  it('answers 200 with every outcome and keeps the sealed cookie only while one can be tried again', async () => {
    const failed = (code: string) => ({ instagramUserId: IG_ID2, ok: false, code });
    for (const code of ['account_in_use', 'limit_reached', 'instagram_token_invalid']) {
      h.results = [okRow, failed(code)];
      const res = await post();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ results: [okRow, failed(code)] });
      expect(cookiesOf(res)).toEqual([expect.stringMatching(/^bx_ig_un_pick=;.*Max-Age=0/i)]);
    }
    for (const code of ['meta_error', 'page_busy', 'not_tried']) {
      h.results = [okRow, failed(code)];
      const res = await post();
      expect(res.status).toBe(200);
      expect(cookiesOf(res)).toEqual([]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(h.calls[0]).toEqual(['connectMany', { pickCookie: 'sealed-pick', instagramUserIds: [IG_ID, IG_ID2] }]);
  });

  it('answers a refusal of the whole request with its fixed code', async () => {
    h.fail = new InstagramError('state_mismatch');
    const res = await post();
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('state_mismatch');
  });
});

describe('Instagram Login routes on a Unified-only deployment', () => {
  it('stay off: the new Meta app has no Instagram app', async () => {
    enable();
    const { POST: legacyConnect } = await import('../connect/route');
    const res = await legacyConnect(req('/api/instagram/connect', 'POST', {}));
    expect(res.status).toBe(503);
  });
});
