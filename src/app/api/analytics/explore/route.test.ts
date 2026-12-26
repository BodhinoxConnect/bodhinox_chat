import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({ role: 'viewer' as string, signedIn: true, limited: false, tenants: [] as unknown[], runs: [] as unknown[][] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    const { UnauthorizedError } = await import('@/lib/auth/errors');
    if (!h.signedIn) throw new UnauthorizedError();
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' };
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => (h.limited ? { success: false, reset: Date.now() + 1000 } : { success: true }),
  rateLimitResponse: () => new Response(JSON.stringify({ error: 'slow down' }), { status: 429 }),
}));
// The check of the filter itself: usable-channels.integration.test.ts.
vi.mock('@/lib/analytics/usable-channels', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/usable-channels')>()), assertReportChannels: async () => {},
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (context: unknown, operation: (tx: unknown, tz: string) => Promise<unknown>) => {
    h.tenants.push(context);
    return operation({}, 'Asia/Kolkata');
  },
}));
vi.mock('@/lib/analytics/explore/engine', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/explore/engine')>()),
  runExplore: async (...args: unknown[]) => { h.runs.push(args); return [{ id: 'a', status: 'ok' }]; },
}));

import { GET } from './route';

const CARD = { id: 'a', measures: ['chats.new'], group: 'time', split: null, channel: null, outlook: false };
const get = (query: string, cards: unknown = [CARD]) =>
  GET(new Request(`http://x/api/analytics/explore?${query}&cards=${encodeURIComponent(JSON.stringify(cards))}`));

beforeEach(() => {
  h.role = 'viewer';
  h.signedIn = true;
  h.limited = false;
  h.tenants = [];
  h.runs = [];
});

it('requires a session and a role of the workspace, and limits how often it is asked', async () => {
  h.signedIn = false;
  expect((await get('preset=7d')).status).toBe(401);
  h.signedIn = true;
  h.role = 'none';
  expect((await get('preset=7d')).status).toBe(403);
  h.role = 'viewer';
  h.limited = true;
  expect((await get('preset=7d')).status).toBe(429);
  expect(h.tenants).toEqual([]);
});

it('answers the cards for the workspace and period, never cached', async () => {
  const number = '33333333-3333-4333-8333-333333333333';
  const res = await get(`from=2026-10-01&to=2026-10-10&number=${number}&compare=1`);
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(await res.json()).toMatchObject({
    range: { startDay: '2026-10-01', endDay: '2026-10-10', days: 10, timezone: 'Asia/Kolkata' },
    previousRange: { startDay: '2026-09-21', endDay: '2026-09-30' },
    cards: [{ id: 'a', status: 'ok' }],
  });
  expect(h.tenants).toEqual([expect.objectContaining({ accountId: ACCOUNT, role: 'viewer' })]);
  expect(h.runs[0][0]).toMatchObject({ accountId: ACCOUNT, role: 'viewer', filters: { whatsappConfigId: number } });
  expect(h.runs[0].slice(1)).toEqual([[{ ...CARD, where: [] }], { compare: true }]);
});

it('compares only when asked', async () => {
  await get('preset=7d');
  expect(h.runs[0][2]).toEqual({ compare: false });
});

it('refuses bad cards, numbers and periods with 400, without repeating them', async () => {
  for (const [query, cards] of [
    ['preset=7d', []], ['preset=7d', [{ ...CARD, measures: ['orders.total_minor'] }]], ['preset=7d&number=nope', [CARD]], ['preset=year', [CARD]],
  ] as const) {
    const res = await get(query, cards);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/total_minor|nope|year/);
  }
  expect((await GET(new Request('http://x/api/analytics/explore?preset=7d'))).status).toBe(400);
  expect(h.runs).toEqual([]);
});
