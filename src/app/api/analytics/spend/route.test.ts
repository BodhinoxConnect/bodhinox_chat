// GET /api/analytics/spend (backlog 321): 404 while WHATSAPP_SPEND_REPORT_ENABLED is off (no session read), owners and admins only, a
// custom role needs Manage in Reports and in Billing, and the two downloads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', custom: undefined as unknown, sessions: 0, report: [] as unknown[][], detail: [] as unknown[][] }));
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
vi.mock('@/lib/analytics/whatsapp-spend', async () => {
  const { AnalyticsInputError } = await import('@/lib/analytics/queries');
  const { AnalyticsRangeError } = await import('@/lib/analytics/range');
  return {
    spendReport: async (...args: unknown[]) => { h.report.push(args.slice(1)); return { totals: [] }; },
    spendDetail: async (...args: unknown[]) => {
      h.detail.push(args.slice(1));
      if (args[3] === 'all') throw new AnalyticsInputError('Invalid detail');
      if (args[3] === 'numbers') throw new AnalyticsRangeError('Too many', 'range_too_long');
      return [{ day: '2026-12-01' }];
    },
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/spend?${query}`));
beforeEach(() => {
  Object.assign(h, { role: 'admin', custom: undefined, sessions: 0, report: [], detail: [] });
  vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('spend route', () => {
  it.each([undefined, '', '1', 'TRUE'])('answers 404 without reading the session while the switch is %s', async (value) => {
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', value as string);
    expect((await get()).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it.each(['owner', 'admin'])('answers a %s for their own workspace, never cached', async (role) => {
    h.role = role;
    const res = await get('preset=last_month');
    expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(await res.json()).toMatchObject({ range: { preset: 'last_month' }, spend: { totals: [] } });
    expect(h.report[0]).toMatchObject(['11111111-1111-4111-8111-111111111111', { preset: 'last_month' }, role]);
  });

  it.each(['agent', 'viewer'])('refuses a %s, the downloads too, without reading anything', async (role) => {
    h.role = role;
    for (const query of ['preset=30d', 'preset=30d&detail=countries', 'preset=30d&detail=numbers']) expect((await get(query)).status).toBe(403);
    expect([h.report, h.detail]).toEqual([[], []]);
  });

  it('needs Manage in Billing too for a custom role', async () => {
    const status = async (billing: string) => {
      h.custom = { id: 'r', name: 'Reports', baseRole: 'admin', access: { reports: 'admin', billing }, restricted: [] };
      return (await get()).status;
    };
    expect([await status('none'), await status('viewer'), await status('admin')]).toEqual([403, 403, 200]);
    expect(h.report).toHaveLength(1);
  });

  it('gives the lines of a download, 400 for an unknown one and for too many lines', async () => {
    expect(await (await get('preset=30d&detail=countries')).json()).toMatchObject({ rows: [{ day: '2026-12-01' }] });
    expect(h.report).toEqual([]);
    expect((await get('preset=30d&detail=all')).status).toBe(400);
    const long = await get('preset=30d&detail=numbers');
    expect([long.status, (await long.json()).code]).toEqual([400, 'range_too_long']);
  });
});
