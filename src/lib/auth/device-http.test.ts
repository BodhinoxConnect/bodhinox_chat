// v1.4-p: the sign-in answers and the two emailed-link actions over HTTP. Real database: device-trust.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ login: vi.fn(), limit: vi.fn(), revoke: vi.fn(), approve: vi.fn(), block: vi.fn(), status: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
vi.mock('./service', async (original) => ({
  ...(await original<typeof import('./service')>()), login: h.login, enforceAuthRateLimit: h.limit, revokeSessions: h.revoke,
}));
vi.mock('./device-trust', async (original) => ({
  ...(await original<typeof import('./device-trust')>()), approveDevice: h.approve, blockDevice: h.block, deviceLinkStatus: h.status,
}));
vi.mock('./session', () => ({ requireSession: vi.fn(), resolveEnrollmentSession: async () => ({ userId: 'u', sessionId: 's' }), assertMutation: vi.fn() }));
import { DeviceApprovalRequiredError } from './device-trust';
import { AuthError } from './errors';
import { handleAuthGet, handleAuthPost } from './http';

const ORIGIN = 'https://crm.test', CSRF = 'c'.repeat(43), DEVICE = 'd'.repeat(43), LINK = 'l'.repeat(43);
const issued = { accessToken: 'a', refreshToken: 'r', csrfToken: 'x', expiresAt: new Date(Date.now() + 60_000), sessionId: 's' };
const post = (action: string, body: unknown, options: { cookie?: string; headers?: Record<string, string> } = {}) =>
  handleAuthPost(new Request(`${ORIGIN}/api/auth/${action}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-csrf-token': CSRF, cookie: `bnx_csrf=${CSRF}; ${options.cookie ?? ''}`, ...options.headers },
  }), action);
const native = (body: unknown) => handleAuthPost(new Request(`${ORIGIN}/api/auth/token-login`, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
}), 'token-login');
const credentials = { email: 'ada@example.test', password: 'pw' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', ORIGIN);
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  h.login.mockResolvedValue({ ...issued, deviceToken: DEVICE });
  h.block.mockResolvedValue('r'.repeat(43));
});
afterEach(() => vi.unstubAllEnvs());

describe('sign-in and the device cookie', () => {
  it('sets it on success and on "approve this device first"; signing out keeps it', async () => {
    const ok = await post('login', credentials, { cookie: `bnx_device=${DEVICE}` });
    expect(h.login.mock.calls[0][1].client).toMatchObject({ deviceToken: DEVICE });
    expect(ok.cookies.get('bnx_device')).toMatchObject({ value: DEVICE, httpOnly: true, sameSite: 'lax', maxAge: 400 * 86400 });

    h.login.mockRejectedValue(new DeviceApprovalRequiredError(DEVICE));
    const refused = await post('login', credentials);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe('device_approval_required');
    expect(refused.cookies.getAll().map((cookie) => cookie.name)).toEqual(['bnx_device']);

    const out = await post('logout', {});
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).not.toContain('bnx_device');
  });

  it('a token client sends deviceToken back and gets device_token, also when refused', async () => {
    const body = { clientMode: 'token', ...credentials, deviceToken: DEVICE };
    expect(await (await native(body)).json()).toMatchObject({ access_token: 'a', device_token: DEVICE });
    expect(h.login).toHaveBeenCalledWith(expect.not.objectContaining({ deviceToken: DEVICE }), expect.objectContaining({ client: expect.objectContaining({ deviceToken: DEVICE }) }));
    h.login.mockRejectedValue(new DeviceApprovalRequiredError(DEVICE));
    const refused = await native(body);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: 'device_approval_required' }, device_token: DEVICE });
  });

  it('is as before with the switch off: no device read, set or accepted', async () => {
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
    h.login.mockResolvedValue(issued);
    const ok = await post('login', credentials, { cookie: `bnx_device=${DEVICE}` });
    expect(h.login.mock.calls[0][1]).toEqual({ userAgent: null, ip: null });
    expect(ok.cookies.getAll().map((cookie) => cookie.name)).toEqual(['bnx_access', 'bnx_refresh', 'bnx_csrf']);
    expect(Object.keys(await (await native({ clientMode: 'token', ...credentials })).json())).not.toContain('device_token');
    expect((await native({ clientMode: 'token', ...credentials, deviceToken: DEVICE })).status).toBe(400);
  });
});

describe('emailed device links', () => {
  const cookie = `bnx_device_link=${LINK}`;
  it('approve needs the cookie, the pre-auth CSRF token and our origin, and creates no session', async () => {
    expect((await post('device-approve', {}, { cookie, headers: { 'x-csrf-token': 'z'.repeat(43) } })).status).toBe(403);
    expect((await post('device-approve', {}, { cookie, headers: { origin: 'https://evil.test' } })).status).toBe(403);
    expect((await post('device-approve', {})).status).toBe(400);
    expect((await post('device-approve', { extra: 1 }, { cookie })).status).toBe(400);
    expect(h.approve).not.toHaveBeenCalled();
    const ok = await post('device-approve', {}, { cookie });
    expect(await ok.json()).toEqual({ ok: true });
    expect(h.approve).toHaveBeenCalledWith(LINK, null);
    expect(ok.cookies.getAll()).toEqual([expect.objectContaining({ name: 'bnx_device_link', value: '', maxAge: 0 })]);
    expect(h.limit.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(['global-device-approve', 'device-link-ip', 'device-link']));
  });

  it('block ends the session cookies and hands over a reset link', async () => {
    const response = await post('device-block', {}, { cookie });
    expect(await response.json()).toEqual({ ok: true, next: '/reset-password' });
    expect(response.cookies.get('bnx_access')?.value).toBe('');
    expect(response.cookies.get('bnx_recovery')).toMatchObject({ value: 'r'.repeat(43), httpOnly: true });
    h.block.mockRejectedValue(new AuthError('This link is invalid or expired', 400, 'link_invalid'));
    expect((await post('device-block', {}, { cookie })).status).toBe(400);
  });

  it('the status is a read, and everything is 404 with the switch off', async () => {
    h.status.mockResolvedValue({ valid: true, action: 'block' });
    const get = (value?: string) => handleAuthGet(new Request(`${ORIGIN}/api/auth/device-link`, { headers: value ? { cookie: value } : {} }), 'device-link');
    expect(await (await get()).json()).toEqual({ valid: false });
    expect(await (await get(cookie)).json()).toEqual({ valid: true, action: 'block' });
    for (const action of ['device-approve', 'device-block']) expect((await handleAuthGet(new Request(`${ORIGIN}/api/auth/${action}`, { headers: { cookie } }), action)).status).toBe(404);
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
    expect((await get(cookie)).status).toBe(404);
    for (const action of ['device-approve', 'device-block']) expect((await post(action, {}, { cookie })).status).toBe(404);
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.block).not.toHaveBeenCalled();
  });
});
