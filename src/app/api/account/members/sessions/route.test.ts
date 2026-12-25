// /api/account/members/sessions (v1.4-p). The account and role rules in SQL: src/lib/auth/member-sessions.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), mutation: vi.fn(), list: vi.fn(), revoke: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, resolveEnrollmentSession: vi.fn(), assertMutation: h.mutation }));
vi.mock('@/lib/auth/device-sessions', () => ({ listMemberSessions: h.list, revokeMemberSession: h.revoke }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
import { ForbiddenError } from '@/lib/auth/errors';
import { DELETE, GET } from './route';

const ID = '22222222-2222-4222-8222-222222222222';
const url = 'https://crm.test/api/account/members/sessions';
const end = (query: string) => DELETE(new Request(url + query, { method: 'DELETE' }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', sessionId: 's', role: h.role }));
  h.mutation.mockResolvedValue(undefined);
  h.list.mockResolvedValue([{ id: ID }]);
  h.revoke.mockResolvedValue(true);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('members’ sessions', () => {
  it('is 404 with the switch off, before the session is read', async () => {
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
    expect((await GET(new Request(url))).status).toBe(404);
    expect((await end(`?id=${ID}`)).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });
  it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
    h.role = role;
    expect((await GET(new Request(url))).status).toBe(403);
    expect((await end(`?id=${ID}`)).status).toBe(403);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.revoke).not.toHaveBeenCalled();
  });
  it('lists and ends as the caller', async () => {
    const list = await GET(new Request(url));
    expect(list.headers.get('cache-control')).toBe('private, no-store');
    expect(await list.json()).toEqual({ sessions: [{ id: ID }] });
    expect(await (await end(`?id=${ID}`)).json()).toEqual({ revoked: 1 });
    expect(h.revoke).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', role: 'admin' }), ID, null);
    h.revoke.mockResolvedValue(false);
    expect((await end(`?id=${ID}`)).status).toBe(404);
  });
  it('checks CSRF, the query and the rate limit first', async () => {
    for (const query of ['', '?id=nope', `?id=${ID}&all=1`]) expect((await end(query)).status).toBe(400);
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await end(`?id=${ID}`)).status).toBe(429);
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await end(`?id=${ID}`)).status).toBe(403);
    expect(h.revoke).not.toHaveBeenCalled();
  });
});
