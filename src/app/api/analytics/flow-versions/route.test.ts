// GET /api/analytics/flow-versions (backlog 316): 404 while FLOW_REPORTS_ENABLED is off (no session read), and otherwise the same
// members as GET /api/analytics/flows.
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
vi.mock('@/lib/analytics/flow-report', async () => {
  const { AnalyticsInputError } = await import('@/lib/analytics/queries');
  return {
    flowReport: async (...args: unknown[]) => {
      h.asked.push(args.slice(1));
      if (!(args[3] as { flowId: string | null }).flowId) throw new AnalyticsInputError('Invalid flow');
      return { versions: [] };
    },
  };
});

import { HEAVY_AT_ONCE, HEAVY_WAIT_MS, withHeavyReport } from '@/lib/analytics/heavy';
import { areaOfPath } from '@/lib/auth/route-areas';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query: string) => GET(new Request(`http://x/api/analytics/flow-versions?${query}`));
beforeEach(() => {
  Object.assign(h, { role: 'viewer', custom: undefined, sessions: 0, asked: [] });
  vi.stubEnv('FLOW_REPORTS_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('flow versions route', () => {
  it.each([undefined, '', '1', 'TRUE'])('answers 404 without reading the session while the switch is %s', async (value) => {
    vi.stubEnv('FLOW_REPORTS_ENABLED', value as string);
    expect((await get('preset=30d&flow=f')).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it.each(['viewer', 'agent', 'admin', 'owner'])('answers a %s for their own workspace, never cached', async (role) => {
    h.role = role;
    const res = await get('preset=7d&flow=f&version=a&with=none&goal=step%3Apay');
    expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(await res.json()).toMatchObject({ range: { preset: '7d' }, report: { versions: [] } });
    expect(h.asked).toEqual([['11111111-1111-4111-8111-111111111111', expect.objectContaining({ days: 7 }), { flowId: 'f', first: 'a', second: 'none', goal: 'step:pay' }]]);
  });

  it('is in the same area as the present flow figures, so the same custom roles read it', () => {
    expect([areaOfPath('/api/analytics/flow-versions'), areaOfPath('/api/analytics/flows')]).toEqual(['reports', 'reports']);
  });

  it('answers a custom role with Reports and without Automation, as the present flow figures do', async () => {
    h.custom = { id: 'r', name: 'Reports only', baseRole: 'agent', access: { reports: 'viewer', automation: 'none', campaigns: 'none' }, restricted: [] };
    expect((await get('preset=7d&flow=f')).status).toBe(200);
    expect(h.asked).toHaveLength(1);
  });

  it('waits its turn with the heavy reports, and says so when none ends', async () => {
    let end = () => {};
    const others = Array.from({ length: HEAVY_AT_ONCE }, () => withHeavyReport(() => new Promise<void>((done) => { const before = end; end = () => { before(); done(); }; })));
    vi.useFakeTimers();
    try {
      const waiting = get('preset=7d&flow=f');
      await vi.advanceTimersByTimeAsync(HEAVY_WAIT_MS + 1);
      const res = await waiting;
      expect([res.status, (await res.json()).code]).toEqual([503, 'busy']);
      expect(h.asked).toEqual([]);
    } finally {
      vi.useRealTimers();
      end();
      await Promise.all(others);
    }
  });

  it('refuses a role that is unknown, and answers 400 without a flow', async () => {
    h.role = 'nobody';
    expect((await get('preset=7d&flow=f')).status).toBe(403);
    expect(h.asked).toEqual([]);
    h.role = 'viewer';
    expect((await get('preset=7d')).status).toBe(400);
  });
});
