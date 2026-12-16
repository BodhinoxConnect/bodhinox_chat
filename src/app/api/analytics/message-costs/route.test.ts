// GET /api/analytics/message-costs: owners and admins only (Meta spend is billing-class).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', calls: [] as unknown[][] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' }),
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({}, 'UTC'),
}));
vi.mock('@/lib/analytics/message-costs', () => ({
  messageCostSummary: async (...args: unknown[]) => {
    h.calls.push(args.slice(1));
    return { categories: [], totals: [], free: { customerService: 0, entryPoint: 0, other: 0 }, syncedAt: null, billingUrl: 'x' };
  },
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = () => GET(new Request('http://x/api/analytics/message-costs?preset=this_month'));

beforeEach(() => {
  Object.assign(h, { role: 'admin', calls: [] });
  __resetRateLimitForTests();
});

describe('message costs route', () => {
  it.each(['owner', 'admin'])('answers a %s with the workspace summary for the range, never cached', async (role) => {
    h.role = role;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.costs.free).toEqual({ customerService: 0, entryPoint: 0, other: 0 });
    expect(body.range.preset).toBe('this_month');
    expect(h.calls[0][0]).toBe('11111111-1111-4111-8111-111111111111');
  });

  it.each(['agent', 'viewer'])('refuses a %s without reading anything', async (role) => {
    h.role = role;
    expect((await get()).status).toBe(403);
    expect(h.calls).toEqual([]);
  });
});
