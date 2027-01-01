// Backlog 270: GET /api/instagram/flows/{id}/next-post. While a switch is off it answers 503 before any session or database
// work; then the session, and the service checks the role and the flow (mocked here; next-posts.integration.test.ts runs it).
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const FLOW = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'viewer', signedIn: true, sessions: 0, fail: false, calls: [] as unknown[], limits: [] as unknown[], rateOk: true }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
}));
vi.mock('@/lib/instagram/next-posts', () => ({
  nextPostStatus: async (actor: { accountId: string; role: string }, flowId: string) => {
    h.calls.push([actor.accountId, actor.role, flowId]);
    if (h.fail) throw new (await import('@/lib/instagram/errors')).InstagramError('not_found');
    return [{ nextAfter: '2027-01-01T00:00:00.000Z', place: 2, post: null }];
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string, options: unknown) => { h.limits.push([key, options]); return { success: h.rateOk }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));

import { GET } from './flows/[id]/next-post/route';

const get = (id = FLOW) => GET(new Request(`https://app.example.test/api/instagram/flows/${id}/next-post`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_COMMENT_SELLING_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  Object.assign(h, { role: 'viewer', signedIn: true, sessions: 0, fail: false, calls: [], limits: [], rateOk: true });
});

it.each(['IG_COMMENT_SELLING_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  const res = await get();
  expect(res.status).toBe(503);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('needs a session, and answers a flow that is not there with 404', async () => {
  h.signedIn = false;
  expect((await get()).status).toBe(401);
  expect(h.calls).toEqual([]);
  h.signedIn = true;
  h.fail = true;
  expect((await get('not-a-uuid')).status).toBe(404);
});

it('is limited per user, before any flow is read or Meta is asked', async () => {
  h.rateOk = false;
  expect((await get()).status).toBe(429);
  expect(h.limits).toEqual([[`instagram:nextPost:${USER}`, { limit: 30, windowMs: 60_000 }]]);
  expect(h.calls).toEqual([]);
  h.signedIn = false;
  expect((await get()).status).toBe(401);
  expect(h.limits).toHaveLength(1);
});

it('answers with the places in line only, private and uncached', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ triggers: [{ nextAfter: '2027-01-01T00:00:00.000Z', place: 2, post: null }] });
  expect(h.calls).toEqual([[ACCOUNT, 'viewer', FLOW]]);
});
