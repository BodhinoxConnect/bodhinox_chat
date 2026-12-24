// GET /api/analytics/failures: 404 while FAILURE_REPORT_ENABLED is off (no session read), else every role.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'viewer', session: true, sessions: 0, calls: [] as unknown[][] }));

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
vi.mock('@/lib/analytics/failures', async (original) => {
  const actual = await original<typeof import('@/lib/analytics/failures')>();
  return {
    ...actual,
    failureReport: async (...args: Parameters<typeof actual.failureReport>) => {
      h.calls.push(args.slice(1));
      return actual.failureReport(...args);
    },
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/failures?${query}`));

beforeEach(() => {
  Object.assign(h, { role: 'viewer', session: true, sessions: 0, calls: [] });
  vi.stubEnv('FAILURE_REPORT_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('failure report route', () => {
  it.each([undefined, 'TRUE', '1'])('answers 404 without reading the session when the switch is %s', async (value) => {
    if (value === undefined) vi.stubEnv('FAILURE_REPORT_ENABLED', undefined as unknown as string);
    else vi.stubEnv('FAILURE_REPORT_ENABLED', value);
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.sessions).toBe(0);
  });

  it.each(['viewer', 'agent', 'admin', 'owner'])('answers a %s with the report, never cached, passing the role', async (role) => {
    h.role = role;
    const res = await get('preset=7d&channel=whatsapp');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.failures).toMatchObject({ total: 0, reasons: [], maxDays: 92 });
    expect(h.calls[0][0]).toBe('11111111-1111-4111-8111-111111111111');
    expect(h.calls[0][2]).toEqual({ channel: 'whatsapp', whatsappConfigId: null });
    expect(h.calls[0][3]).toBe(role);
  });

  it('refuses no session, a range over 92 days and bad filters', async () => {
    h.session = false;
    expect((await get()).status).toBe(401);
    h.session = true;
    expect((await get('from=2026-01-01&to=2026-04-03')).status).toBe(400);
    expect((await get('from=2026-01-01&to=2026-04-02')).status).toBe(200);
    expect((await get('channel=bad')).status).toBe(400);
    expect((await get('number=not-a-uuid')).status).toBe(400);
  });
});
