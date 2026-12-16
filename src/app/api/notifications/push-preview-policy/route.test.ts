import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ role: 'admin', rate: vi.fn(), save: vi.fn(), requireRole: vi.fn(), on: true }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/notifications/push-preview', () => ({ pushPreviewEnabled: () => mocks.on, savePushPreviewPolicy: mocks.save }));

import { PUT } from './route';

const put = (body: unknown) => new Request('http://local.test/api/notifications/push-preview-policy', { method: 'PUT', body: JSON.stringify(body) });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.on = true;
  mocks.role = 'admin';
  mocks.rate.mockResolvedValue({ success: true });
  mocks.requireRole.mockImplementation(async (min: string) => {
    expect(min).toBe('admin');
    if (!['owner', 'admin'].includes(mocks.role)) throw { status: 403 };
    return { accountId: 'tenant-a', userId: 'user-a', role: mocks.role };
  });
});

it('does not exist while the switch is off', async () => {
  mocks.on = false;
  expect((await PUT(put({ forbidden: true }))).status).toBe(404);
  expect(mocks.save).not.toHaveBeenCalled();
});

it.each([['owner', 200], ['admin', 200], ['agent', 403], ['viewer', 403]])('%s gets %i', async (role, status) => {
  mocks.role = role;
  const response = await PUT(put({ forbidden: true, accountId: 'other' }));
  expect(response.status).toBe(status);
  if (status !== 200) return expect(mocks.save).not.toHaveBeenCalled();
  expect(await response.json()).toEqual({ forbidden: true });
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(mocks.save).toHaveBeenCalledWith({ accountId: 'tenant-a', userId: 'user-a', role }, true);
});

it.each([{}, { forbidden: 'yes' }, { forbidden: null }, null])('rejects %j', async (body) => {
  expect((await PUT(put(body))).status).toBe(400);
  expect(mocks.save).not.toHaveBeenCalled();
});

it('is rate limited', async () => {
  mocks.rate.mockResolvedValue({ success: false });
  expect((await PUT(put({ forbidden: true }))).status).toBe(429);
  expect(mocks.save).not.toHaveBeenCalled();
});
