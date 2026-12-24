import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  signedIn: true,
  advanced: true,
  masked: false,
  features: [] as string[],
  tenants: [] as unknown[],
  sql: [] as { text: string; values: unknown[] }[],
}));

vi.mock('@/lib/billing/entitlements', async (original) => {
  const actual = await original<typeof import('@/lib/billing/entitlements')>();
  return {
    ...actual,
    requireFeature: async (_tx: unknown, _account: string, feature: string) => {
      h.features.push(feature);
      if (!h.advanced) throw new actual.PlanLimitError('Not in the plan');
    },
  };
});
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    const { UnauthorizedError } = await import('@/lib/auth/errors');
    if (!h.signedIn) throw new UnauthorizedError();
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response(null, { status: 429 }) }));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (context: unknown, operation: (tx: unknown, tz: string) => Promise<unknown>) => {
    h.tenants.push(context);
    return operation({
      $queryRaw: async (sql: { text: string; values: unknown[] }) => {
        h.sql.push({ text: sql.text.replace(/\s+/g, ' '), values: sql.values });
        return [{ id: 'c1', channel: 'whatsapp', status: 'open', name: 'Ravi 919876543210', phone: '+919876543210', at: new Date('2026-10-02T04:00:00Z') }];
      },
      $queryRawUnsafe: async () => [{ role: 'viewer', mask_phone_numbers: h.masked }],
    }, 'Asia/Kolkata');
  },
}));

import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { GET } from './route';

const get = (query: string) => GET(new Request(`http://x/api/analytics/point?from=2026-10-01&to=2026-10-10&${query}`));

beforeEach(() => {
  h.signedIn = true;
  h.advanced = true;
  h.masked = false;
  h.features = [];
  h.tenants = [];
  h.sql = [];
});

describe('GET /api/analytics/point', () => {
  it('requires a session', async () => {
    h.signedIn = false;
    expect((await get('metric=new&group=day&key=2026-10-02')).status).toBe(401);
    expect(h.sql).toEqual([]);
  });

  it('lists the chats this member may open, in their workspace, uncached', async () => {
    const res = await get('metric=new&group=day&key=2026-10-02&channel=whatsapp');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ rows: [{ id: 'c1', phone: '+919876543210', at: '2026-10-02T04:00:00.000Z' }], more: false });
    // The visibility rule reads the member and role from this context.
    expect(h.tenants).toEqual([{ accountId: ACCOUNT, userId: USER, role: 'viewer' }]);
    expect(h.sql).toHaveLength(1);
    expect(h.sql[0].text).toContain(conversationVisibleSql('c').replace(/\s+/g, ' '));
    expect(h.sql[0].values).toEqual(expect.arrayContaining([ACCOUNT, 'whatsapp', '2026-10-02']));
    expect(h.features).toEqual([]);
  });

  it('never sends a number to a member who sees masked numbers', async () => {
    h.masked = true;
    const body = await (await get('metric=failed&group=channel&key=whatsapp')).text();
    expect(body).toContain('c1');
    expect(body).not.toContain('9876543210');
  });

  it('refuses a missing or wrong metric, group, key or filter with 400', async () => {
    for (const query of ['', 'metric=messages&group=day&key=2026-10-02', 'metric=new&group=product&key=none', 'metric=new&group=day&key=today',
      'metric=new&group=day', 'metric=new&group=day&key=2026-10-02&channel=sms', 'metric=new&group=day&key=2026-10-02&number=1'])
      expect((await get(query)).status, query).toBe(400);
    expect(h.sql).toEqual([]);
  });

  it("needs the Team report's plan feature for a member's point", async () => {
    expect((await get(`metric=resolved&group=member&key=${USER}`)).status).toBe(200);
    expect(h.features).toEqual(['advanced_reports']);
    h.advanced = false;
    h.sql = [];
    expect((await get(`metric=resolved&group=member&key=${USER}`)).status).toBe(402);
    // As a filter too, however the word is written.
    for (const word of ['member', '\\u006dember'])
      expect((await get(`metric=new&group=channel&key=whatsapp&where=${encodeURIComponent(`[{"group":"${word}","keys":["${USER}"]}]`)}`)).status, word).toBe(402);
    expect(h.sql).toEqual([]);
  });
});
