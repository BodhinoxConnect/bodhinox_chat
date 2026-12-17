// /api/account/security (v1.4-p). Real RLS: src/lib/db/rls-sweep.integration.test.ts and device-trust.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'owner', session: vi.fn(), mutation: vi.fn(), load: vi.fn(), save: vi.fn(), mark: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, resolveEnrollmentSession: vi.fn(), assertMutation: h.mutation }));
vi.mock('@/lib/account/security-settings', () => ({ loadApproveNewDevices: h.load, saveApproveNewDevices: h.save }));
vi.mock('@/lib/auth/device-trust', async (original) => ({ ...(await original<typeof import('@/lib/auth/device-trust')>()), markDeviceApproved: h.mark }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
import { ForbiddenError } from '@/lib/auth/errors';
import { GET, PUT } from './route';

const url = 'https://crm.test/api/account/security';
const get = () => GET(new Request(url));
const put = (body: unknown) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(body) }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', 'smtp://mail.test');
  vi.stubEnv('AUTH_EMAIL_FROM', 'crm@example.test');
  h.role = 'owner';
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', sessionId: 's', role: h.role }));
  h.mutation.mockResolvedValue(undefined);
  h.load.mockResolvedValue(false);
  h.mark.mockResolvedValue(true);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('workspace security settings', () => {
  it('is 404 with the switch off, before the session is read', async () => {
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await put({ approveNewDevices: true })).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });
  it.each([['viewer', 403, 403], ['agent', 403, 403], ['admin', 200, 403], ['owner', 200, 200]])('%s: read %i, save %i', async (role, read, save) => {
    h.role = role;
    expect((await get()).status).toBe(read);
    expect((await put({ approveNewDevices: false })).status).toBe(save);
    expect(h.save).toHaveBeenCalledTimes(save === 200 ? 1 : 0);
  });
  it('turning it on keeps the owner’s own device approved; turning it off touches no device', async () => {
    expect(await (await put({ approveNewDevices: true })).json()).toEqual({ approveNewDevices: true, emailConfigured: true });
    expect(h.save).toHaveBeenCalledWith({ accountId: 'a', userId: 'u', role: 'owner' }, true);
    expect(h.mark).toHaveBeenCalledWith('s');
    h.mark.mockClear();
    await put({ approveNewDevices: false });
    expect(h.mark).not.toHaveBeenCalled();
  });
  it('a session from before the switch has no device to approve: refused, nothing is saved', async () => {
    h.mark.mockResolvedValue(false);
    const refused = await put({ approveNewDevices: true });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe('sign_in_again');
    expect(h.save).not.toHaveBeenCalled();
    expect((await put({ approveNewDevices: false })).status).toBe(200);
  });
  it('cannot be turned on without outgoing email, but can be turned off', async () => {
    vi.stubEnv('SMTP_URL', '');
    const refused = await put({ approveNewDevices: true });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe('email_unavailable');
    expect(h.save).not.toHaveBeenCalled();
    expect((await put({ approveNewDevices: false })).status).toBe(200);
  });
  it('checks CSRF, the body and the rate limit first', async () => {
    for (const body of [{}, { approveNewDevices: 'true' }, { approveNewDevices: true, extra: 1 }]) expect((await put(body)).status).toBe(400);
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put({ approveNewDevices: true })).status).toBe(429);
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await put({ approveNewDevices: true })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
});
