// The /api/messenger routes (v2.3-f): 404 before any session work while Messenger is off or not configured; then session,
// Origin/CSRF, admin role, demo refusal, rate limit, strict bodies. The callback's state checks run for real.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333', ROW = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'admin', signedIn: true, mutationOk: true, sessions: 0, demo: false, cookies: {} as Record<string, string>, calls: [] as unknown[][],
  fail: null as unknown, login: null as { pickCookie: string } | null, outcome: { connected: [], failed: [] } as { connected: unknown[]; failed: unknown[] },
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
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => (h.cookies[name] ? { value: h.cookies[name] } : undefined) }) }));
vi.mock('@/lib/platform/demo', async (original) => ({ ...(await original<typeof import('@/lib/platform/demo')>()), isDemoWorkspace: async () => h.demo }));
vi.mock('@/lib/messenger/connection', async (original) => {
  const real = await original<typeof import('@/lib/messenger/connection')>();
  const fake = (name: string, answer: () => unknown) => async (...args: unknown[]) => {
    if (h.fail) throw h.fail;
    h.calls.push([name, ...args]);
    return answer();
  };
  return {
    ...real,
    startLogin: fake('start', () => ({ url: 'https://www.facebook.com/dialog/oauth?config_id=1', stateCookie: 'signed-state' })),
    completeLogin: async (...args: Parameters<typeof real.completeLogin>) => {
      if (!h.login) return real.completeLogin(...args);
      h.calls.push(['complete', ...args]);
      return h.login;
    },
    listChoices: fake('choices', () => [{ pageId: '501', name: 'Shop', connectable: true, missingTasks: [] }]),
    connectPages: fake('connect', () => h.outcome),
    listPages: fake('pages', () => [{ id: ROW }]),
    disconnectPage: fake('disconnect', () => ({ id: ROW, status: 'disconnected' })),
    checkPage: fake('health', () => ({ id: ROW, status: 'active' })),
  };
});

import { PlanLimitError } from '@/lib/billing/entitlements';
import { signPageLoginState } from '@/lib/instagram/page-login';
import { MessengerError } from '@/lib/messenger/errors';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as callback } from './callback/route';
import { POST as choices } from './choices/route';
import { POST as connect } from './connect/route';
import { DELETE as disconnect } from './pages/[id]/route';
import { POST as health } from './pages/[id]/health/route';
import { GET as pages } from './pages/route';
import { POST as start } from './start/route';

const SECRET = 'test-only-meta-secret', NONCE = 'n'.repeat(32);
const req = (path: string, method: string, body?: unknown) => new Request(`https://app.example.test/api/messenger/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const context = { params: Promise.resolve({ id: ROW }) };
const CHANGES = {
  start: () => start(req('start', 'POST', {})),
  choices: () => choices(req('choices', 'POST', {})),
  connect: () => connect(req('connect', 'POST', { pageIds: ['501'] })),
  disconnect: () => disconnect(req(`pages/${ROW}`, 'DELETE'), context),
  health: () => health(req(`pages/${ROW}/health`, 'POST'), context),
};
const answer = (state = NONCE, code = 'abc') => callback(req(`callback?state=${state}&code=${code}`, 'GET'));
const codeFor = (r: Response) => new URL(r.headers.get('location')!).searchParams.get('code');
const pending = (over = {}, secret = `messenger:${SECRET}`) =>
  signPageLoginState(secret, { nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, ...over });
const fetchMock = vi.fn(async () => { throw new Error('no Meta call expected'); });

beforeEach(() => {
  for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET_PRIMARY: SECRET, MESSENGER_LOGIN_CONFIG_ID: '2',
    META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(key, value);
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0, demo: false, cookies: {}, calls: [], fail: null, login: null,
    outcome: { connected: [{ id: ROW, pageId: '501' }], failed: [] } });
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  __resetRateLimitForTests();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it.each([['MESSENGER_ENABLED', 'false'], ['MESSENGER_ENABLED', '1'], ['MESSENGER_LOGIN_CONFIG_ID', ''], ['META_PAGE_WEBHOOK_VERIFY_TOKEN', '']])(
  'every route answers 404 before any session work with %s=%s', async (name, value) => {
    vi.stubEnv(name, value);
    for (const route of [...Object.values(CHANGES), () => pages(req('pages', 'GET')), () => answer()]) {
      const res = await route();
      expect([res.status, await res.json()]).toEqual([404, { error: 'not_found' }]);
    }
    expect([h.sessions, h.calls]).toEqual([0, []]);
  });

it.each(Object.entries(CHANGES))('%s needs a session, our own origin and CSRF proof, and the admin role', async (_name, change) => {
  h.signedIn = false;
  expect((await change()).status).toBe(401);
  h.signedIn = true;
  h.mutationOk = false;
  expect((await change()).status).toBe(403);
  h.mutationOk = true;
  h.role = 'agent';
  const res = await change();
  expect([res.status, await res.json()]).toEqual([403, { error: 'forbidden' }]);
  expect(h.calls).toEqual([]);
  h.role = 'owner';
  const ok = await change();
  expect([ok.status, ok.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
});

it.each(['start', 'connect'] as const)('%s refuses the demo workspace', async (name) => {
  h.demo = true;
  expect((await CHANGES[name]()).status).toBe(403);
  expect(h.calls).toEqual([]);
});

it.each([['start', 10], ['choices', 20], ['connect', 10], ['health', 6]] as const)('%s is limited per person', async (name, limit) => {
  for (let i = 0; i < limit; i++) expect((await CHANGES[name]()).status).toBe(200);
  expect((await CHANGES[name]()).status).toBe(429);
});

it('the Pages may be read by any member; bodies are strict', async () => {
  h.role = 'viewer';
  expect(await (await pages(req('pages', 'GET'))).json()).toEqual({ pages: [{ id: ROW }] });
  h.role = 'admin';
  h.calls = [];
  for (const body of [{}, { pageIds: [] }, { pageIds: ['x'] }, { pageIds: [501] }, { pageIds: Array(11).fill('501') }, { pageIds: ['501'], pageToken: 'x' }])
    expect((await connect(req('connect', 'POST', body))).status, JSON.stringify(body)).toBe(400);
  __resetRateLimitForTests();
  expect((await start(req('start', 'POST', { configId: '9' }))).status).toBe(400);
  expect((await choices(req('choices', 'POST', { token: 'x' }))).status).toBe(400);
  expect(h.calls).toEqual([]);
});

it('start sets the signed state as an httpOnly Lax cookie of these routes only', async () => {
  const cookie = (await CHANGES.start()).headers.getSetCookie()[0];
  expect(cookie).toMatch(/^bx_ms_state=signed-state;/);
  for (const part of [/HttpOnly/i, /SameSite=lax/i, /Secure/i, /Path=\/api\/messenger(;|$)/, /Max-Age=600/]) expect(cookie).toMatch(part);
});

it('connect passes the sealed sign-in on, ends it only when every Page is connected, and says why nothing was', async () => {
  h.cookies.bx_ms_pick = 'sealed';
  const all = await CHANGES.connect();
  expect(h.calls[0]).toEqual(['connect', { accountId: ACCOUNT, userId: USER, role: 'admin' }, { pickCookie: 'sealed', pageIds: ['501'] }]);
  expect(all.headers.getSetCookie()[0]).toMatch(/^bx_ms_pick=;.*Max-Age=0/i);
  h.outcome = { connected: [{ id: ROW, pageId: '501' }], failed: [{ pageId: '502', code: 'page_in_use' }] };
  const some = await CHANGES.connect();
  expect([some.status, await some.json(), some.headers.getSetCookie()]).toEqual([200, h.outcome, []]);
  for (const [code, status] of [['page_in_use', 409], ['plan_limit', 402], ['save_failed', 500], ['messenger_permission_missing', 409]]) {
    h.outcome = { connected: [], failed: [{ pageId: '502', code }] };
    const none = await CHANGES.connect();
    expect([none.status, await none.json()]).toEqual([status, { error: code, failed: h.outcome.failed }]);
  }
});

it('failures answer a fixed code; the unexpected one says nothing', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const [error, status, body] of [[new MessengerError('page_busy'), 409, { error: 'page_busy' }],
    [new PlanLimitError('Upgrade'), 402, { error: 'plan_limit', message: 'Upgrade' }], [new Error('secret-detail'), 500, { error: 'Internal server error' }]] as const) {
    h.fail = error;
    const res = await CHANGES.disconnect();
    expect([res.status, await res.json()]).toEqual([status, body]);
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain('secret-detail');
  log.mockRestore();
});

describe('callback', () => {
  it('seals the sign-in for this admin and goes back to Settings with nothing secret in the address', async () => {
    h.cookies.bx_ms_state = pending();
    h.login = { pickCookie: 'sealed-pick' };
    const res = await answer();
    expect([res.status, res.headers.get('location'), res.headers.get('referrer-policy')]).toEqual([303, 'https://app.example.test/settings?tab=messenger&messenger=select', 'no-referrer']);
    const set = res.headers.getSetCookie();
    expect(set.find((c) => c.startsWith('bx_ms_state='))).toMatch(/Max-Age=0/i);
    expect(set.find((c) => c.startsWith('bx_ms_pick=sealed-pick'))).toMatch(/HttpOnly/i);
  });

  it.each([
    ['no cookie', () => undefined],
    ['a changed cookie', () => `${pending().slice(0, -3)}abc`],
    ['a cookie signed with another key', () => pending({}, 'messenger:other-secret')],
    ["the Instagram login's cookie", () => pending({}, SECRET)],
    ["another workspace's sign-in", () => pending({ accountId: OTHER })],
    ["another person's sign-in", () => pending({ userId: OTHER })],
    ['an old sign-in', () => pending({ expiresAt: Date.now() - 1 })],
    ['another nonce', () => pending({ nonce: 'm'.repeat(32) })],
  ])('refuses %s before any Meta call and keeps the pending sign-in', async (_name, cookie) => {
    const value = cookie();
    if (value) h.cookies.bx_ms_state = value;
    const res = await answer();
    expect([codeFor(res), res.headers.getSetCookie()]).toEqual(['state_mismatch', []]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers a fixed code to a visitor, an agent, a decline and a bad code', async () => {
    h.signedIn = false;
    expect(codeFor(await answer())).toBe('signed_out');
    h.signedIn = true;
    h.role = 'agent';
    expect(codeFor(await answer())).toBe('forbidden');
    h.role = 'admin';
    h.cookies.bx_ms_state = pending();
    expect(codeFor(await answer(NONCE, '%3Cb%3E'))).toBe('invalid_request');
    const declined = await callback(req(`callback?error=access_denied&error_description=text&state=${NONCE}`, 'GET'));
    expect(codeFor(declined)).toBe('denied');
    expect(declined.headers.getSetCookie()[0]).toMatch(/^bx_ms_state=;/);
    // A stranger's link does not end the sign-in.
    expect((await callback(req('callback?error=access_denied&state=x', 'GET'))).headers.getSetCookie()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
