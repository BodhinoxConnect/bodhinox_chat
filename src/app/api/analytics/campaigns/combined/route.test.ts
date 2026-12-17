// GET /api/analytics/campaigns/combined and its CSV: 404 while the switch is off (no session read), else every role.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'viewer', session: true, sessions: 0 }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    if (!h.session) {
      const { UnauthorizedError } = await import('@/lib/auth/errors');
      throw new UnauthorizedError();
    }
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' };
  },
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({ $queryRaw: async () => [] }, 'UTC'),
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as exportCsv } from './export/route';
import { GET } from './route';

const ID = '33333333-3333-4333-8333-333333333333';
const request = (query: string) => new Request(`http://x/api/analytics/campaigns/combined?${query}`);

beforeEach(() => {
  Object.assign(h, { role: 'viewer', session: true, sessions: 0 });
  vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe.each([['report', GET], ['export', exportCsv]] as const)('combined campaign %s', (_name, handler) => {
  it('answers 404 without reading the session while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', '');
    expect((await handler(request(`ids=${ID}`))).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it('refuses no session and a bad choice', async () => {
    h.session = false;
    expect((await handler(request(`ids=${ID}`))).status).toBe(401);
    h.session = true;
    for (const query of ['', 'ids=x', `ids=${ID}&template=promo`]) expect((await handler(request(query))).status).toBe(400);
  });

  it('answers a viewer, never cached, and passes the rate limit through', async () => {
    const res = await handler(request(`ids=${ID}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    let last = res;
    for (let i = 0; i < 60; i++) last = await handler(request(`ids=${ID}`));
    expect(last.status).toBe(429);
  });
});

it('downloads the CSV as an attachment', async () => {
  const res = await exportCsv(request('template=promo'));
  expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
  expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="campaigns-combined.csv"');
  expect(await res.text()).toContain('"total"');
});
