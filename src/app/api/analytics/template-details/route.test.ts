// GET /api/analytics/template-details (backlog 327): 404 while TEMPLATE_REPORTS_ENABLED is off (no session read), the members of
// GET /api/analytics/templates, its turn with the heavy reports, and the cost only for who may see it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'viewer', custom: undefined as unknown, sessions: 0, asked: [] as unknown[][] }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's', customRole: h.custom };
  },
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({}, 'UTC'),
}));
vi.mock('@/lib/analytics/template-report', () => ({ templateReport: async (...args: unknown[]) => { h.asked.push(args.slice(1)); return { templates: [] }; } }));

import { HEAVY_AT_ONCE, HEAVY_WAIT_MS, withHeavyReport } from '@/lib/analytics/heavy';
import { areaOfPath } from '@/lib/auth/route-areas';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=7d&templateId=t') => GET(new Request(`http://x/api/analytics/template-details?${query}`));
const withCost = () => h.asked.at(-1)?.at(-1);
beforeEach(() => {
  Object.assign(h, { role: 'viewer', custom: undefined, sessions: 0, asked: [] });
  vi.stubEnv('TEMPLATE_REPORTS_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('template details route', () => {
  it.each([undefined, '', '1', 'TRUE'])('answers 404 without reading the session while the switch is %s', async (value) => {
    vi.stubEnv('TEMPLATE_REPORTS_ENABLED', value as string);
    expect((await get()).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it.each([['viewer', false], ['agent', false], ['admin', true], ['owner', true]])('answers a %s for their own workspace, never cached; cost: %s', async (role, cost) => {
    h.role = role as string;
    const res = await get('preset=7d&templateId=t&with=u,v');
    expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(h.asked).toEqual([['11111111-1111-4111-8111-111111111111', expect.objectContaining({ days: 7 }), { templateId: 't', withIds: 'u,v' }, cost]]);
  });

  it('gives a custom role the counts with Reports, and the cost only with Manage in Billing too', async () => {
    expect([areaOfPath('/api/analytics/template-details'), areaOfPath('/api/analytics/templates')]).toEqual(['reports', 'reports']);
    h.role = 'admin';
    for (const [billing, cost] of [['none', false], ['viewer', false], ['admin', true]] as const) {
      h.custom = { id: 'r', name: 'Reports', baseRole: 'admin', access: { reports: 'admin', campaigns: 'none', billing }, restricted: [] };
      expect((await get()).status).toBe(200);
      expect(withCost()).toBe(cost);
    }
  });

  it('refuses an unknown role', async () => {
    h.role = 'nobody';
    expect((await get()).status).toBe(403);
    expect(h.asked).toEqual([]);
  });

  it('waits its turn with the heavy reports, and says so when none ends', async () => {
    let end = () => {};
    const others = Array.from({ length: HEAVY_AT_ONCE }, () => withHeavyReport(() => new Promise<void>((done) => { const before = end; end = () => { before(); done(); }; })));
    vi.useFakeTimers();
    try {
      const waiting = get();
      await vi.advanceTimersByTimeAsync(HEAVY_WAIT_MS + 1);
      const res = await waiting;
      expect([res.status, (await res.json()).code, h.asked]).toEqual([503, 'busy', []]);
    } finally {
      vi.useRealTimers();
      end();
      await Promise.all(others);
    }
  });
});
