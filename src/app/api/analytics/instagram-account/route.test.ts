// v2.4-h: GET /api/analytics/instagram-account. The switch, the session and role, the default account, and a
// counts-only response. The real report runs over a fake tenant transaction.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const IG = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  signedIn: true, role: 'viewer' as string, tenants: [] as unknown[], queries: [] as { sql: string; values: unknown[] }[],
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    const { UnauthorizedError } = await import('@/lib/auth/errors');
    if (!h.signedIn) throw new UnauthorizedError();
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: ACCOUNT, role: h.role, sessionId: 's',
      user: { id: 'u', email: 'a@b.test', user_metadata: { full_name: 'A' } } };
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => new Response('{}', { status: 429 }),
}));
// The check of the filter itself: usable-channels.integration.test.ts.
vi.mock('@/lib/analytics/usable-channels', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/usable-channels')>()), assertReportChannels: async () => {},
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (context: unknown, operation: (tx: unknown, tz: string) => Promise<unknown>) => {
    h.tenants.push(context);
    return operation({
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        h.queries.push({ sql, values });
        if (sql.includes('FROM instagram_accounts')) return [{ id: IG, username: 'shop' }];
        if (sql.includes('audience IS NOT NULL')) {
          return [{ day: '2026-12-18', audience: { age: [{ k: '25-34', v: 30 }, { k: '18-24', v: 10 }], gender: [{ k: 'F', v: 40 }] } }];
        }
        return [
          { day: '2026-12-17', status: 'ok', followers_total: 90, new_followers: 2, reach: 40 },
          { day: '2026-12-18', status: 'ok', followers_total: 95, new_followers: 5, reach: null },
        ];
      },
    }, 'UTC');
  },
}));

import { GET } from './route';

const get = (query = 'preset=30d') => GET(new Request(`https://app.example.test/api/analytics/instagram-account?${query}`));

beforeEach(() => {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_INSIGHTS_ENABLED', 'true');
  h.signedIn = true;
  h.role = 'viewer';
  h.tenants = [];
  h.queries = [];
});
afterEach(() => vi.unstubAllEnvs());

it('answers 503 ig_insights_not_enabled while the switch is off, before any session or database call', async () => {
  vi.stubEnv('IG_INSIGHTS_ENABLED', '');
  h.signedIn = false;
  const response = await get();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'ig_insights_not_enabled' });
  expect(h.tenants).toEqual([]);
  expect(h.queries).toEqual([]);
});

it('needs a session', async () => {
  h.signedIn = false;
  expect((await get()).status).toBe(401);
  expect(h.queries).toEqual([]);
});

it('gives a viewer counts only, for the oldest connected account when the account param is malformed', async () => {
  const response = await get('preset=30d&account=not-a-uuid');
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({
    account: { id: IG, username: 'shop' }, status: 'ok', followersNow: 95, followersChange: 5, smallAccount: true,
    series: [{ day: '2026-12-17', followersTotal: 90, newFollowers: 2, reach: 40 }, { day: '2026-12-18', followersTotal: 95, newFollowers: 5, reach: null }],
    audience: { day: '2026-12-18', age: [{ key: '25-34', value: 30, share: 75 }, { key: '18-24', value: 10, share: 25 }], gender: [{ key: 'F', value: 40, share: 100 }], city: [] },
  });
  expect(body.range).toMatchObject({ preset: '30d' });
  expect(h.queries[0].sql).toMatch(/status<>'disconnected'\s+AND \? ORDER BY created_at, id/);
  // Every query names the workspace.
  for (const query of h.queries) expect(query.values[0]).toBe(ACCOUNT);
  const text = JSON.stringify(body);
  for (const secret of ['access_token', 'token_enc', 'ig_user_id', 'Meta API error']) expect(text).not.toContain(secret);
});

it('reads the chosen account, scoped to the workspace', async () => {
  await get(`preset=30d&account=${IG.toUpperCase()}`);
  expect(h.queries[0].sql).toContain('AND id=');
  expect(h.queries[0].values).toEqual([ACCOUNT, IG]);
});
