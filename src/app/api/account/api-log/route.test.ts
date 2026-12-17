// v1.3-o: the request log route. Admins only; 404 while the switch is off.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', KEY = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', list: vi.fn<(...args: unknown[]) => Promise<unknown>>() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({ from: () => {
    const b: Record<string, unknown> = {};
    Object.assign(b, { select: () => b, eq: () => b, maybeSingle: async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null }) });
    return b;
  } }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/api/request-log', () => ({ listApiRequestLog: h.list }));

import { GET } from './route';

const get = (query = '') => GET(new Request(`http://x/api/account/api-log${query}`));
beforeEach(() => { h.role = 'admin'; h.list.mockReset().mockResolvedValue({ entries: [], next_cursor: null }); vi.stubEnv('API_LOGS_ENABLED', 'true'); });
afterEach(() => vi.unstubAllEnvs());

it('is a 404 while off, and for admins only', async () => {
  h.role = 'agent';
  expect((await get()).status).toBe(403);
  vi.stubEnv('API_LOGS_ENABLED', '');
  h.role = 'owner';
  expect((await get()).status).toBe(404);
  expect(h.list).not.toHaveBeenCalled();
});

it('passes the filters and cursor through, uncached', async () => {
  const res = await get(`?key_id=${KEY}&status=errors&cursor=abc`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.list).toHaveBeenLastCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, { keyId: KEY, errorsOnly: true, cursor: 'abc' });
  await get();
  expect(h.list).toHaveBeenLastCalledWith(expect.anything(), { keyId: null, errorsOnly: false, cursor: null });
});

it('refuses a malformed key id', async () => {
  expect((await get('?key_id=nope')).status).toBe(400);
  expect(h.list).not.toHaveBeenCalled();
});
