// The two routes of the inbox reports (backlog 318): 404 while INBOX_REPORTS_ENABLED is off, before the session is read, and 400
// range_too_long above 90 days. Roles, custom roles and other workspaces: src/lib/analytics/inbox-reports.integration.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sessions: 0, asked: [] as unknown[] }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) =>
    op({ $queryRaw: async (...query: unknown[]) => { h.asked.push(query); throw new Error('stop'); } }, 'UTC'),
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as report } from './route';
import { GET as list } from './unanswered/route';

const routes = [['report', report], ['list', list]] as const;
const get = (handler: typeof report, query = 'preset=30d') => handler(new Request(`http://x/api/analytics/inbox-reports?${query}`));
beforeEach(() => {
  Object.assign(h, { sessions: 0, asked: [] });
  vi.stubEnv('INBOX_REPORTS_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

it.each(routes)('%s: 404 without reading the session unless the switch is exactly on', async (_name, handler) => {
  for (const value of ['', '1', 'TRUE']) {
    vi.stubEnv('INBOX_REPORTS_ENABLED', value);
    expect((await get(handler)).status).toBe(404);
  }
  expect(h).toEqual({ sessions: 0, asked: [] });
});

it.each(routes)('%s: refuses more than 90 days without asking the database', async (_name, handler) => {
  const response = await get(handler, 'preset=custom&from=2026-01-01&to=2026-04-01');
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'range_too_long' });
  expect(h.asked).toEqual([]);
});
