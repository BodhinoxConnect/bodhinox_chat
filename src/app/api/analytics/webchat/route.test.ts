// GET /api/analytics/webchat and /export (v1.2-w8): 404 while WEBCHAT_ENABLED is off (no session read),
// else viewer and above on a plan with web_chat, never cached; summary=1 runs the totals only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WIDGETS = [{ id: '55555555-5555-4555-8555-555555555555', name: 'Shop', deleted: false }];
const h = vi.hoisted(() => ({ role: 'viewer', session: true, sessions: 0, feature: true, sql: [] as string[], values: [] as unknown[] }));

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
// The check of the filter itself: usable-channels.integration.test.ts.
vi.mock('@/lib/analytics/usable-channels', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/usable-channels')>()), assertReportChannels: async () => {},
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      h.sql.push(q.sql);
      h.values.push(...q.values);
      return q.sql.includes('FROM web_widgets') ? WIDGETS : [];
    },
  }, 'UTC'),
}));
vi.mock('@/lib/billing/entitlements', async (original) => {
  const actual = await original<typeof import('@/lib/billing/entitlements')>();
  return {
    ...actual,
    requireFeature: async (_tx: unknown, _account: string, feature: 'web_chat') => {
      if (feature !== 'web_chat') throw new Error('wrong feature');
      if (!h.feature) throw new actual.PlanLimitError('Website chat is not in this plan');
    },
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as EXPORT } from './export/route';
import { GET } from './route';

const W = '44444444-4444-4444-8444-444444444444';
const req = (query: string) => new Request(`http://x/api/analytics/webchat?${query}`);
const get = (query = 'preset=7d') => GET(req(query));
const both = [['report', GET], ['export', EXPORT]] as const;

beforeEach(() => {
  Object.assign(h, { role: 'viewer', session: true, sessions: 0, feature: true, sql: [], values: [] });
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('website chat report routes', () => {
  it.each(both)('%s answers 404 without reading the session while the switch is off', async (_name, route) => {
    for (const value of [undefined, 'TRUE', '1', '']) {
      vi.stubEnv('WEBCHAT_ENABLED', value as string);
      expect((await route(req('preset=7d'))).status).toBe(404);
    }
    expect(h.sessions).toBe(0);
    expect(h.sql).toEqual([]);
  });

  it.each(both)('%s refuses no session (401), a plan without web chat (402), a bad widget and a bad range (400)', async (_name, route) => {
    h.session = false;
    expect((await route(req('preset=7d'))).status).toBe(401);
    h.session = true;
    h.feature = false;
    const locked = await route(req('preset=7d'));
    expect(locked.status).toBe(402);
    expect(await locked.json()).toEqual({ error: 'Website chat is not in this plan' });
    h.feature = true;
    expect((await route(req('preset=7d&widget=nope'))).status).toBe(400);
    expect((await route(req('preset=forever'))).status).toBe(400);
  });

  it.each(['viewer', 'agent', 'admin', 'owner'])('answers a %s with the report, never cached', async (role) => {
    h.role = role;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['previousRange', 'range', 'webchat', 'widgets']);
    expect(body.widgets).toEqual(WIDGETS);
    expect(body.webchat.series).toHaveLength(7);
    expect(body.webchat.totals).toMatchObject({ sessions: 0, leadRate: null });
  });

  it('passes the widget filter', async () => {
    expect((await get(`preset=7d&widget=${W}&channel=bad&number=bad`)).status).toBe(200);
    expect(h.values).toContain(W);
  });

  it('summary=1 runs only the totals', async () => {
    const body = await (await get('preset=7d&summary=1')).json();
    expect(Object.keys(body.webchat)).toEqual(['totals']);
    expect(h.sql.some((q) => q.includes('json_build_object') || q.includes('FROM web_widgets'))).toBe(false);
  });

  it('exports a CSV attachment, the whole report even with summary=1', async () => {
    const res = await EXPORT(req('preset=7d&summary=1'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="website-chat.csv"');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await res.text()).match(/"day"/g)).toHaveLength(7);
  });
});
