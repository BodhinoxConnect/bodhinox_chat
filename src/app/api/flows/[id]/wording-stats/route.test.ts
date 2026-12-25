// GET /api/flows/[id]/wording-stats (left-c): any member, this workspace's flow only, 404 with the switch off.
// The SQL and RLS are proven in src/lib/flows/wordings.integration.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ roles: [] as string[], fail: false }));
class Unauthorized extends Error { status = 401; }
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async (role: string) => {
    h.roles.push(role);
    if (h.fail) throw new Unauthorized();
    return { accountId: 'account-a', userId: 'viewer-1', role: 'viewer' };
  },
  toErrorResponse: (err: unknown) => Response.json({ error: 'x' }, { status: err instanceof Unauthorized ? 401 : 500 }),
}));
vi.mock('@/lib/audience/http', async (original) => ({ ...(await original<typeof import('@/lib/audience/http')>()), tenantOf: (c: unknown) => c }));
vi.mock('@/lib/db/tenant', async (original) => ({
  ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: async (_t: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock('@/lib/flows/wordings', () => ({
  readWordingStats: async (_tx: unknown, accountId: string, flowId: string) =>
    (accountId === 'account-a' && flowId === FLOW ? { hi: [{ index: 0, sends: 4, replies: 1 }] } : null),
}));

import { GET } from './route';

const FLOW = '11111111-1111-4111-8111-111111111111';
const get = (id: string) => GET(new Request('http://localhost/'), { params: Promise.resolve({ id }) });

beforeEach(() => { vi.stubEnv('DM_VARIATIONS_ENABLED', 'true'); h.roles = []; h.fail = false; });
afterEach(() => vi.unstubAllEnvs());

it('returns the counts to any member, uncached', async () => {
  const res = await get(FLOW);
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ stats: { hi: [{ index: 0, sends: 4, replies: 1 }] } });
  expect(h.roles).toEqual(['viewer']);
});

it('answers 404 for another flow, a malformed id or the switch off, and 401 without a session', async () => {
  expect((await get('nope')).status).toBe(404);
  expect((await get('22222222-2222-4222-8222-222222222222')).status).toBe(404);
  h.fail = true;
  expect((await get(FLOW)).status).toBe(401);
  h.roles = [];
  vi.stubEnv('DM_VARIATIONS_ENABLED', '');
  expect((await get(FLOW)).status).toBe(404);
  expect(h.roles).toEqual([]);
});
