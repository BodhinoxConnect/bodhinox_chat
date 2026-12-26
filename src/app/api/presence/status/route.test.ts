import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getCurrentAccount: vi.fn(), read: vi.fn(), write: vi.fn(), rate: vi.fn(() => ({ success: true })) }));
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
  readManualStatus: mocks.read,
  writeManualStatus: mocks.write,
}));

import { GET, PUT } from './route';

const own = { accountId: 'tenant-a', userId: 'user-a', role: 'viewer' };
const put = (body: unknown) => new Request('http://local.test/api/presence/status', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
  mocks.getCurrentAccount.mockResolvedValue({ ...own, db: {}, account: { id: 'tenant-a', name: 'A' } });
  mocks.rate.mockReturnValue({ success: true });
  mocks.read.mockResolvedValue({ status: 'busy', on_shift: false });
  mocks.write.mockImplementation(async (_ctx: unknown, status: string) => ({ status, on_shift: true }));
});
afterEach(() => { vi.unstubAllEnvs(); });

it('is not there while the switch is off', async () => {
  vi.stubEnv('AGENT_STATUS_V2_ENABLED', '1');
  expect([(await GET()).status, (await PUT(put({ status: 'busy' }))).status]).toEqual([404, 404]);
  expect(mocks.getCurrentAccount).not.toHaveBeenCalled();
});
it('reads and sets the caller’s own status from the session, privately', async () => {
  const got = await GET();
  expect(await got.json()).toEqual({ status: 'busy', on_shift: false });
  expect(got.headers.get('Cache-Control')).toContain('private');
  expect(mocks.read).toHaveBeenCalledWith(own);
  const saved = await PUT(put({ status: 'busy' }));
  expect([saved.status, await saved.json()]).toEqual([200, { status: 'busy', on_shift: true }]);
  expect(mocks.write).toHaveBeenCalledWith(own, 'busy');
  expect(mocks.rate).toHaveBeenCalledWith('presence:status:user-a', expect.anything());
});
it.each([[null], [{}], [['busy']], [{ status: 'offline' }], [{ status: 'busy', user_id: 'user-b' }], [{ status: 'busy', account_id: 'tenant-b' }]])(
  'refuses %j without writing', async (body) => {
    const response = await PUT(put(body));
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid_status']);
    expect(mocks.write).not.toHaveBeenCalled();
  });
it('is rate limited per member and answers the auth error', async () => {
  mocks.rate.mockReturnValue({ success: false });
  expect((await PUT(put({ status: 'away' }))).status).toBe(429);
  mocks.getCurrentAccount.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
  expect([(await GET()).status, (await PUT(put({ status: 'away' }))).status]).toEqual([401, 401]);
  expect(mocks.write).not.toHaveBeenCalled();
});
