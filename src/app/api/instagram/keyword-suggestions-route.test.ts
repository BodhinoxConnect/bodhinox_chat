// v3.3-a: POST /api/instagram/accounts/{id}/keyword-suggestions. While a switch is off it answers 503 before any session
// work; then session, Origin/CSRF, admin role, rate limit, id and a strict body, and only then the service (mocked here;
// src/lib/instagram/comment-keywords.integration.test.ts runs it on PostgreSQL).
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const IG = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({ role: 'admin', signedIn: true, mutationOk: true, sessions: 0, calls: [] as unknown[], fail: null as unknown }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/instagram/keyword-suggestions', () => ({
  keywordSuggestions: async (actor: { accountId: string }, id: string, mediaId: string) => {
    if (h.fail) throw h.fail;
    h.calls.push([actor.accountId, id, mediaId]);
    return { words: ['price'], comments: 40 };
  },
}));

import { InstagramError } from '@/lib/instagram/errors';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { POST } from './accounts/[id]/keyword-suggestions/route';

const post = (body: unknown = { mediaId: '178' }, id = IG) => POST(
  new Request(`https://app.example.test/api/instagram/accounts/${id}/keyword-suggestions`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const [name, value] of Object.entries({ INSTAGRAM_ENABLED: 'true', IG_COMMENT_MATCH_V2_ENABLED: 'true', INSTAGRAM_APP_ID: '1234567890',
    INSTAGRAM_APP_SECRET: 'test-only-ig-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(name, value);
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0, calls: [], fail: null });
  __resetRateLimitForTests();
});

it.each(['IG_COMMENT_MATCH_V2_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  expect((await post()).status).toBe(503);
  expect(h.sessions).toBe(0);
});

it('needs a session, the Origin and CSRF proof and an admin', async () => {
  h.signedIn = false;
  expect((await post()).status).toBe(401);
  h.signedIn = true;
  h.mutationOk = false;
  expect((await post()).status).toBe(403);
  h.mutationOk = true;
  for (const role of ['agent', 'viewer']) {
    h.role = role;
    expect((await post()).status).toBe(403);
  }
  expect(h.calls).toEqual([]);
});

it('takes one post id, strictly, within the size cap', async () => {
  for (const body of [{}, { mediaId: 178 }, { mediaId: 'x1' }, { mediaId: '1'.repeat(33) }, { mediaId: '178', extra: 1 }]) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
  __resetRateLimitForTests();
  expect((await post(`{"mediaId":"178"${' '.repeat(20_000)}}`)).status).toBe(400);
  expect((await post(undefined, 'not-a-uuid')).status).toBe(404);
  expect(h.calls).toEqual([]);
});

it('answers privately and uncached, and 5 times a minute at most', async () => {
  for (let i = 0; i < 5; i++) {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ words: ['price'], comments: 40 });
  }
  expect((await post()).status).toBe(429);
  expect(h.calls).toHaveLength(5);
  expect(h.calls[0]).toEqual([ACCOUNT, IG, '178']);
});

it('answers the service’s fixed codes', async () => {
  h.fail = new InstagramError('instagram_permission_missing');
  const res = await post();
  expect(res.status).toBe(409);
  expect((await res.json()).error).toBe('instagram_permission_missing');
});
