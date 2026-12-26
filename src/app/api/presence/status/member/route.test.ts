import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const USER = '22222222-2222-4222-8222-222222222222';
const RANK = { viewer: 0, agent: 1, admin: 2, owner: 3 };
const mocks = vi.hoisted(() => ({ role: 'admin' as 'viewer' | 'agent' | 'admin' | 'owner', set: vi.fn(), assertMutation: vi.fn(), rate: vi.fn(() => ({ success: true })) }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (min: 'admin') => {
    if (RANK[mocks.role] < RANK[min]) throw Object.assign(new Error('Forbidden'), { status: 403 });
    return { accountId: 'tenant-a', userId: 'user-a', role: mocks.role };
  },
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ sessionId: 's' }), assertMutation: mocks.assertMutation }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/presence-away', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/presence-away')>()),
  setMemberStatus: mocks.set,
}));

import { PresenceAwayError } from '@/lib/presence-away';
import { PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://local.test/api/presence/status/member', { method: 'PUT', body: JSON.stringify(body) }));
const body = { user_id: USER, status: 'busy' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
  mocks.role = 'admin';
  mocks.rate.mockReturnValue({ success: true });
  mocks.assertMutation.mockResolvedValue(undefined);
  mocks.set.mockImplementation(async (_ctx: unknown, _user: string, status: string) => status);
});
afterEach(() => { vi.unstubAllEnvs(); });

it('is not there while the switch is off', async () => {
  vi.stubEnv('AGENT_STATUS_V2_ENABLED', '');
  expect((await put(body)).status).toBe(404);
  expect(mocks.set).not.toHaveBeenCalled();
});
it.each(['agent', 'viewer'] as const)('refuses a %s', async (role) => {
  mocks.role = role;
  expect((await put(body)).status).toBe(403);
  expect(mocks.set).not.toHaveBeenCalled();
});
it('sets the member as the signed-in admin after the mutation check', async () => {
  const response = await put(body);
  expect([response.status, await response.json()]).toEqual([200, { user_id: USER, status: 'busy' }]);
  expect(mocks.assertMutation).toHaveBeenCalledTimes(1);
  expect(mocks.set).toHaveBeenCalledWith({ accountId: 'tenant-a', userId: 'user-a', role: 'admin' }, USER, 'busy');
});
it('writes nothing when the mutation check or the rate limit refuses', async () => {
  mocks.assertMutation.mockRejectedValueOnce(Object.assign(new Error('CSRF'), { status: 403 }));
  expect((await put(body)).status).toBe(403);
  mocks.rate.mockReturnValue({ success: false });
  expect((await put(body)).status).toBe(429);
  expect(mocks.set).not.toHaveBeenCalled();
});
it.each([[null], [{ status: 'busy' }], [{ user_id: 'x', status: 'busy' }], [{ user_id: USER, status: 'offline' }], [{ ...body, account_id: USER }]])(
  'refuses %j', async (bad) => { expect((await put(bad)).status).toBe(400); expect(mocks.set).not.toHaveBeenCalled(); });
it('answers 404 for someone outside the workspace', async () => {
  mocks.set.mockRejectedValue(new PresenceAwayError('no', 'unknown_member'));
  const response = await put(body);
  expect([response.status, (await response.json()).code]).toEqual([404, 'unknown_member']);
});
