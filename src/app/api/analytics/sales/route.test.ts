// GET /api/analytics/sales (backlog 319): 404 while SALES_REPORTS_ENABLED is off (no session read), the plan gate, and
// 400 range_too_long. Roles, custom roles and other workspaces: src/lib/analytics/sales.integration.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sessions: 0, plan: true, tooMany: false, inputs: [] as unknown[] }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({}, 'UTC'),
}));
vi.mock('@/lib/billing/entitlements', async (original) => {
  const actual = await original<typeof import('@/lib/billing/entitlements')>();
  return { ...actual, requireFeature: async (_tx: unknown, _account: string, feature: string) => {
    if (feature !== 'advanced_reports' || !h.plan) throw new actual.PlanLimitError('Upgrade');
  } };
});
vi.mock('@/lib/analytics/sales', async () => {
  const { AnalyticsRangeError } = await import('@/lib/analytics/range');
  return { salesReport: async (_tx: unknown, input: unknown) => {
    h.inputs.push(input);
    if (h.tooMany) throw new AnalyticsRangeError('Too many', 'range_too_long', { pipelines: [] });
    return { created: 0 };
  } };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/sales?${query}`));
beforeEach(() => {
  Object.assign(h, { sessions: 0, plan: true, tooMany: false, inputs: [] });
  vi.stubEnv('SALES_REPORTS_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

it.each([undefined, '', '1', 'TRUE'])('answers 404 without reading the session when the switch is %s', async (value) => {
  vi.stubEnv('SALES_REPORTS_ENABLED', value as string);
  expect((await get()).status).toBe(404);
  expect(h.sessions).toBe(0);
});

it('answers uncached with the picked pipeline, and with the first one without a choice', async () => {
  const response = await get('preset=7d&pipeline=p1');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ range: { days: 7 }, sales: { created: 0 } });
  await get();
  expect(h.inputs).toMatchObject([{ pipelineId: 'p1', role: 'viewer' }, { pipelineId: null }]);
});

it('refuses a plan without advanced reports, and says when there are too many leads', async () => {
  h.plan = false;
  expect((await get()).status).toBe(402);
  expect(h.inputs).toEqual([]);
  Object.assign(h, { plan: true, tooMany: true });
  const response = await get();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'range_too_long', pipelines: [] });
});
