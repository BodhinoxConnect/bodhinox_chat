import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The durable limiter in memory, with the same 429 refusal (as in ip-limit-http.test.ts).
const h = vi.hoisted(() => ({ counts: new Map<string, number>(), background: [] as Promise<unknown>[], database: vi.fn() }));
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: Promise<unknown>) => { h.background.push(work); },
}));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: h.database }));
vi.mock('./service', async (original) => {
  const { AuthError } = await import('./errors');
  const { currentTermsVersion } = await original<typeof import('./service')>();
  return {
    currentTermsVersion,
    enforceAuthRateLimit: vi.fn(async (action: string, identity: string, maximum = 10) => {
      const key = `${action}:${identity}`;
      h.counts.set(key, (h.counts.get(key) ?? 0) + 1);
      if (h.counts.get(key)! > maximum) throw new AuthError('Too many attempts. Try again later.', 429, 'rate_limited');
    }),
    signup: vi.fn(),
    requestEmail: vi.fn(),
  };
});
import { PHONE_APP_NEXT_PATH } from './callback';
import { cookieNames } from './cookies';
import { randomToken } from './csrf';
import { AuthError } from './errors';
import { AUTH_IP_LIMITS, handleAuthGet, handleAuthPost } from './http';
import { requestEmail, signup } from './service';

const origin = 'https://token-signup.test.invalid';
const ACTIONS = ['token-signup', 'token-reset-request', 'token-verify-request'];
const EMAIL_ACTIONS = ['token-reset-request', 'token-verify-request'];
const address = 'new@example.invalid';
const signupBody = { clientMode: 'token', email: address, password: 'Abcdef1!', fullName: 'New person' };
const bodyOf = (action: string): Record<string, unknown> => action === 'token-signup' ? signupBody : { clientMode: 'token', email: address };
function post(action: string, body: object = bodyOf(action), headers: Record<string, string> = {}, base = origin) {
  return handleAuthPost(new Request(`${base}/api/auth/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.7', ...headers },
    body: JSON.stringify(body),
  }), action);
}
function website(action: string, body: object) {
  const csrf = randomToken();
  return post(action, body, { origin, cookie: `${cookieNames().csrf}=${csrf}`, 'x-csrf-token': csrf });
}

beforeEach(() => {
  vi.stubEnv('APP_URL', origin);
  vi.stubEnv('TOKEN_SIGNUP_ENABLED', 'true');
  vi.mocked(signup).mockImplementation(async (_input, onChecked) => onChecked?.());
  vi.mocked(requestEmail).mockImplementation(async (_input, onChecked) => onChecked?.());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  h.counts.clear();
  h.background.length = 0;
});
describe.each(ACTIONS)('%s', (action) => {
  it.each([undefined, '', 'false', '1', 'TRUE'])('answers 404 not_enabled and does nothing while the switch is %s', async (value) => {
    vi.stubEnv('TOKEN_SIGNUP_ENABLED', value);
    const response = await post(action);
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('not_enabled');
    expect(h.counts.size).toBe(0);
    expect(signup).not.toHaveBeenCalled();
    expect(requestEmail).not.toHaveBeenCalled();
  });
  it.each([
    ['a cookie', { cookie: 'x=1' }, origin],
    ['an origin', { origin }, origin],
    ['a browser fetch header', { 'sec-fetch-mode': 'cors' }, origin],
    ['plain http', {}, 'http://token-signup.test.invalid'],
  ])('refuses a request with %s', async (_label, headers, base) => {
    const response = await post(action, bodyOf(action), headers as Record<string, string>, base);
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe('invalid_client_mode');
    expect(h.counts.size).toBe(0);
  });
  it.each([
    ['next', '/dashboard'], ['invite', 'a'.repeat(43)], ['accountId', '6f1d3b7e-55c5-4f0e-9d5c-3a1f0f2b7c11'], ['plan', 'enterprise'],
    ['clientMode', 'cookie'], ['clientMode', undefined], ['email', 'not-an-address'], ['email', `${'a'.repeat(250)}@example.invalid`],
  ])('refuses %s = %s in the body', async (key, value) => {
    const response = await post(action, { ...bodyOf(action), [key]: value });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('invalid_input');
    expect(signup).not.toHaveBeenCalled();
    expect(requestEmail).not.toHaveBeenCalled();
  });
  it('counts on the website\'s own limits: one IP budget and one application budget for both routes', async () => {
    const web = action.slice('token-'.length);
    const { maximum, action: ipAction } = AUTH_IP_LIMITS[web];
    const webBody = { ...bodyOf(action), clientMode: undefined };
    for (let n = 0; n < maximum; n++)
      expect((await (n % 2 ? website(web, webBody) : post(action))).status).toBe(200);
    const limited = await post(action);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toEqual({ message: 'Too many attempts. Try again later.', code: 'rate_limited' });
    expect((await website(web, webBody)).status).toBe(429);
    expect([...h.counts.keys()].map((key) => key.split(':')[0]).sort()).toEqual([ipAction, `global-${web}`].sort());
    // Another caller has their own budget, until the application's is used up.
    const other = () => post(action, bodyOf(action), { 'x-forwarded-for': '203.0.113.9' });
    expect((await other()).status).toBe(200);
    h.counts.set(`global-${web}:application`, web === 'signup' ? 100 : 1000);
    expect((await other()).status).toBe(429);
  });
  it('answers before the address is looked up, and never sooner than its checks', async () => {
    let checked = () => {}, finish = () => {};
    const slow = (_input: unknown, onChecked?: () => void) => new Promise<void>((resolve) => { checked = onChecked!; finish = resolve; });
    vi.mocked(signup).mockImplementation(slow);
    vi.mocked(requestEmail).mockImplementation(slow);
    let answered = false;
    const response = post(action).then((value) => { answered = true; return value; });
    await vi.waitFor(() => expect(h.background).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
    checked();
    const answer = await response; // The lookup and the email are still running.
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
    expect(answer.headers.get('set-cookie')).toBeNull();
    finish();
    await h.background[0];
  });
  it.each([
    ['the email could not be sent', new AuthError('Verification email could not be sent.', 503, 'email_delivery_failed')],
    ['the database refused', new Error(`failed for ${address}`)],
  ])('a failure after the checks (%s) changes nothing in the answer; the log names no address', async (_label, failure) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fail = async (_input: unknown, onChecked?: () => void) => { onChecked?.(); throw failure; };
    vi.mocked(signup).mockImplementation(fail);
    vi.mocked(requestEmail).mockImplementation(fail);
    const response = await post(action);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    await Promise.all(h.background);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(address);
  });
  it('a failed check is answered as on the website', async () => {
    const fail = async () => { throw new AuthError('Authentication email delivery is not configured', 503, 'email_unavailable'); };
    vi.mocked(signup).mockImplementation(fail);
    vi.mocked(requestEmail).mockImplementation(fail);
    const response = await post(action);
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe('email_unavailable');
  });
});
describe('GET app-options', () => {
  it.each([['true', true], ['', false], ['1', false]])('switch %j: sign_up is %s, and nothing else is told, read, counted or set', async (value, on) => {
    vi.stubEnv('TOKEN_SIGNUP_ENABLED', value);
    const response = await handleAuthGet(new Request(`${origin}/api/auth/app-options`), 'app-options');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sign_up: on, google: false });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(h.counts.size).toBe(0);
    expect(h.database).not.toHaveBeenCalled();
  });
});
describe('what the phone app\'s request becomes', () => {
  it('sign-up: the website\'s sign-up without an invitation, its link marked for the app', async () => {
    expect((await post('token-signup', { ...signupBody, workspaceName: 'Shop', termsVersion: '1' })).status).toBe(200);
    expect(vi.mocked(signup).mock.calls[0][0]).toEqual({
      email: address, password: 'Abcdef1!', fullName: 'New person', workspaceName: 'Shop', termsVersion: '1', next: PHONE_APP_NEXT_PATH,
    });
  });
  it.each(EMAIL_ACTIONS)('%s asks for its own kind of email', async (action) => {
    await post(action);
    expect(vi.mocked(requestEmail).mock.calls[0][0]).toEqual({
      email: address, purpose: action === 'token-reset-request' ? 'reset' : 'verify', next: PHONE_APP_NEXT_PATH,
    });
  });
  it('terms not accepted: 409 with the version and both documents of the website\'s checkbox', async () => {
    vi.stubEnv('TERMS_VERSION', '2026-12');
    vi.mocked(signup).mockRejectedValue(new AuthError('Accept the terms of service to create an account', 400, 'terms_required'));
    const response = await post('token-signup');
    expect(response.status).toBe(409);
    const { error } = await response.json();
    expect(error).toMatchObject({ code: 'terms_required', termsVersion: '2026-12' });
    expect(error.termsText).toMatch(/^# Terms of service/);
    expect(error.termsText).toContain('\n# Privacy policy');
  });
});
