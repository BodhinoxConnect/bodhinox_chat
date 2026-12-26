// GET /api/analytics/calls (v2.0-f): 404 while WHATSAPP_CALLING_ENABLED is off (no session read), else
// viewer and above with { range, previousRange, calls, agentsLocked, numbers }, never cached; the channel
// parameter is ignored. The per-teammate breakdown needs advanced_reports (not even queried without it).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NUMBERS = [{ id: '55555555-5555-4555-8555-555555555555', label: null, isDefault: true }];
const h = vi.hoisted(() => ({ role: 'viewer', session: true, sessions: 0, calls: [] as unknown[][], advanced: true, sql: [] as string[] }));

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
    $queryRaw: async (q: { sql: string }) => {
      h.sql.push(q.sql);
      return q.sql.includes('is_default AS "isDefault"') ? NUMBERS : [];
    },
  }, 'UTC'),
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()),
  getEntitlements: async () => ({ features: { advanced_reports: h.advanced } }),
}));
vi.mock('@/lib/analytics/calls', async (original) => {
  const actual = await original<typeof import('@/lib/analytics/calls')>();
  return {
    ...actual,
    callReport: async (...args: Parameters<typeof actual.callReport>) => {
      h.calls.push(args.slice(1));
      return actual.callReport(...args);
    },
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const A = '11111111-1111-4111-8111-111111111111';
const N = '44444444-4444-4444-8444-444444444444';
const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/calls?${query}`));

beforeEach(() => {
  Object.assign(h, { role: 'viewer', session: true, sessions: 0, calls: [], advanced: true, sql: [] });
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('calls report route', () => {
  it.each([undefined, 'TRUE', '1', ''])('answers 404 without reading the session when the switch is %s', async (value) => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', value as string);
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.sessions).toBe(0);
    expect(h.calls).toEqual([]);
  });

  it.each(['viewer', 'agent', 'admin', 'owner'])('answers a %s with the range, the previous range and the calls, never cached', async (role) => {
    h.role = role;
    const res = await get('preset=7d');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['agentsLocked', 'calls', 'numbers', 'previousRange', 'range']);
    expect(body.agentsLocked).toBe(false);
    expect(body.numbers).toEqual(NUMBERS);
    expect(body.range).toMatchObject({ preset: '7d', days: 7, timezone: 'UTC' });
    expect(body.previousRange).toMatchObject({ preset: 'custom', days: 7 });
    expect(body.calls.totals).toMatchObject({ incoming: 0, answerRate: null, talkSeconds: 0 });
    expect(body.calls.series).toHaveLength(7);
    expect(body.calls.byHour.incoming).toHaveLength(24);
    expect(body.calls.byWeekday.missed).toHaveLength(7);
    expect(body.calls.byWeekHour.incoming).toHaveLength(7);
    expect(body.calls.byWeekHour.missed[0]).toHaveLength(24);
    expect(h.calls[0][0]).toBe(A);
    expect(h.calls[0][3]).toEqual({ whatsappConfigId: null });
  });

  it('leaves out the teammate breakdown (without querying it) on a plan without advanced_reports', async () => {
    h.advanced = false;
    const res = await get('preset=7d');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentsLocked).toBe(true);
    expect(body.calls.agents).toEqual([]);
    expect(body.calls.totals).toMatchObject({ incoming: 0 });
    expect(body.numbers).toEqual(NUMBERS);
    expect(h.calls[0][4]).toEqual({ agents: false });
    expect(h.sql.some((q) => q.includes('p.full_name'))).toBe(false);
    h.advanced = true;
    h.sql = [];
    expect((await get('preset=7d')).status).toBe(200);
    expect(h.sql.some((q) => q.includes('p.full_name'))).toBe(true);
  });

  it('passes the number filter and ignores the channel', async () => {
    expect((await get(`preset=7d&channel=instagram&number=${N}`)).status).toBe(200);
    expect(h.calls[0][3]).toEqual({ whatsappConfigId: N });
    expect((await get('preset=7d&channel=bad')).status).toBe(200);
  });

  it('refuses no session, an invalid range and a bad number', async () => {
    h.session = false;
    expect((await get()).status).toBe(401);
    h.session = true;
    expect((await get('preset=forever')).status).toBe(400);
    expect((await get('from=2026-04-03&to=2026-04-01')).status).toBe(400);
    expect((await get('preset=7d&bucket=hour')).status).toBe(400);
    expect((await get('number=not-a-uuid')).status).toBe(400);
  });
});
