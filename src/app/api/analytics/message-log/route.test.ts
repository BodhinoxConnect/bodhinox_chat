// GET /api/analytics/message-log (v1.3-n): the switch, the session, the 90 days, the filters and masking.
// What the list holds is covered by src/lib/reports/message-log.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', session: true, sessions: 0, masked: false, lists: [] as unknown[][] }));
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
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({}, 'UTC'),
}));
vi.mock('@/lib/inbox/masking-apply', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/masking-apply')>()), loadPhoneMask: async () => h.masked,
}));
vi.mock('@/lib/reports/message-log', async (original) => ({
  ...(await original<typeof import('@/lib/reports/message-log')>()),
  resolvePhoneContactIds: async () => ['66666666-6666-4666-8666-666666666666'],
  listMessageLog: async (_tx: unknown, ...args: unknown[]) => { h.lists.push(args); return { messages: [], next_cursor: null }; },
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`http://x/api/analytics/message-log?${query}`));

beforeEach(() => {
  Object.assign(h, { role: 'admin', session: true, sessions: 0, masked: false, lists: [] });
  vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/analytics/message-log', () => {
  it.each(['', 'TRUE', '1'])('is 404 without reading the session while the switch is %j', async (value) => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', value);
    expect((await get()).status).toBe(404);
    expect(h.sessions).toBe(0);
  });

  it('needs a session', async () => {
    h.session = false;
    expect((await get()).status).toBe(401);
  });

  it('passes the filters on and lets only an admin export', async () => {
    const response = await get('preset=30d&channel=whatsapp&source=api&status=failed&limit=20&phone=%2B919812345678');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ messages: [], next_cursor: null, masked: false, canExport: true, maxDays: 90 });
    expect(h.lists[0][1]).toMatchObject({ channel: 'whatsapp', source: 'api', status: 'failed', limit: 20, contactIds: ['66666666-6666-4666-8666-666666666666'] });
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await (await get()).json()).canExport).toBe(false);
    }
  });

  it.each(['preset=custom&from=2026-01-01&to=2026-04-01', 'preset=30d&source=robot', 'preset=30d&status=gone', 'preset=30d&cursor=x', 'preset=30d&limit=101'])(
    'refuses %s with 400', async (query) => {
      expect((await get(query)).status).toBe(400);
      expect(h.lists).toEqual([]);
    });

  it('names a range that is too long, and only that', async () => {
    expect(await (await get('preset=custom&from=2026-01-01&to=2026-04-01')).json()).toMatchObject({ code: 'range_too_long' });
    expect(await (await get('preset=30d&cursor=x')).json()).not.toHaveProperty('code');
  });

  it('a member who sees masked numbers gets a masked list and may not search by number', async () => {
    Object.assign(h, { role: 'agent', masked: true });
    expect((await (await get()).json()).masked).toBe(true);
    expect(h.lists[0][0]).toMatchObject({ masked: true });
    expect((await get('preset=30d&phone=919812345678')).status).toBe(403);
    expect(h.lists).toHaveLength(1);
  });
});
