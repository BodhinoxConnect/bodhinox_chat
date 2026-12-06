import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  rate: vi.fn(() => ({ success: true })),
}));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: mocks.getCurrentAccount,
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/presence-away', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/presence-away')>()),
  readManualAway: mocks.read,
  writeManualAway: mocks.write,
}));

import { GET, PUT } from './route';

const ctx = { accountId: 'tenant-a', userId: 'user-a', role: 'viewer', db: {}, account: { id: 'tenant-a', name: 'A' } };
const own = { accountId: 'tenant-a', userId: 'user-a', role: 'viewer' };
const put = (body: unknown) => new Request('http://local.test/api/presence/away', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCurrentAccount.mockResolvedValue(ctx);
  mocks.rate.mockReturnValue({ success: true });
  mocks.read.mockResolvedValue(false);
  mocks.write.mockImplementation(async (_ctx: unknown, away: boolean) => away);
});

it('returns the caller’s own switch, privately', async () => {
  mocks.read.mockResolvedValue(true);
  const response = await GET();
  expect(await response.json()).toEqual({ away: true });
  expect(response.headers.get('Cache-Control')).toContain('private');
  expect(mocks.read).toHaveBeenCalledWith(own);
});

it('lets any member, a viewer included, set their own switch from the session identity', async () => {
  const response = await PUT(put({ away: true }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ away: true });
  expect(mocks.write).toHaveBeenCalledWith(own, true);
  expect(mocks.rate).toHaveBeenCalledWith('presence:away:user-a', expect.anything());
});

it.each([
  [null],
  [{}],
  [{ away: 'yes' }],
  [[true]],
  // Never another member's row: a body naming a user or account is refused, not ignored.
  [{ away: true, user_id: 'user-b' }],
  [{ away: true, account_id: 'tenant-b' }],
])('refuses %j without writing', async (body) => {
  const response = await PUT(put(body));
  expect(response.status).toBe(400);
  expect(mocks.write).not.toHaveBeenCalled();
});

it('is rate limited per member', async () => {
  mocks.rate.mockReturnValue({ success: false });
  const response = await PUT(put({ away: false }));
  expect(response.status).toBe(429);
  expect(mocks.write).not.toHaveBeenCalled();
});

it('answers the auth error when there is no live session or membership', async () => {
  mocks.getCurrentAccount.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
  expect((await GET()).status).toBe(401);
  expect((await PUT(put({ away: true }))).status).toBe(401);
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});
