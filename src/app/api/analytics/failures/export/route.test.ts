// GET /api/analytics/failures/export: the report as CSV, through the JSON route's guards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sessions: 0 }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'agent', sessionId: 's' };
  },
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({}, 'UTC'),
}));
vi.mock('@/lib/analytics/failures', async (original) => {
  const actual = await original<typeof import('@/lib/analytics/failures')>();
  return {
    ...actual,
    failureReport: async (_tx: unknown, _acc: string, range: { days: number }) => {
      if (range.days > 92) {
        const { AnalyticsRangeError } = await import('@/lib/analytics/range');
        throw new AnalyticsRangeError('too long');
      }
      const row = {
        code: 131047, reason: 'window_closed', group: 'window_closed', retry: 'after_customer_replies', action: 'send_template',
        chat: 2, campaign: 1, total: 3, autoRetried: null,
        error_title: 'SECRET-TITLE', error_details: 'SECRET-DETAILS', content: 'SECRET-CONTENT',
      };
      return { total: 3, chat: 2, campaign: 1, groups: [{ group: 'window_closed', total: 3 }], reasons: [row], metaLimits: [], maxDays: 92 };
    },
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/failures/export?${query}`));

beforeEach(() => {
  h.sessions = 0;
  vi.stubEnv('FAILURE_REPORT_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('failure report CSV export', () => {
  it('answers 404 without a session read while the switch is off', async () => {
    vi.stubEnv('FAILURE_REPORT_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it('downloads ids and counts as a CSV attachment', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="failed-messages.csv"');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.text();
    expect(body.replace(/^\uFEFF/, '').split('\r\n')[0]).toBe('code,group,reason,retry,chat,campaign,total');
    expect(body).toContain('"131047","window_closed","window_closed","after_customer_replies","2","1","3"');
    expect(body).not.toMatch(/SECRET/);
  });

  it('passes a refused report through unchanged', async () => {
    const res = await get('from=2026-01-01&to=2026-04-03');
    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Type')).toContain('application/json');
  });
});
