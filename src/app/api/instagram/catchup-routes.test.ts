// v2.4-a: the "Run on recent comments" routes. While a switch is off they answer 503 before any session or database
// work; then session, Origin/CSRF, admin role, ids, strict bodies and rate limits, and only then the service (mocked
// here; src/lib/instagram/comment-catchup.integration.test.ts runs it on PostgreSQL).
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const FLOW = '33333333-3333-4333-8333-333333333333', IG = '44444444-4444-4444-8444-444444444444';
const RUN = vi.hoisted(() => '77777777-7777-4777-8777-777777777777');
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
vi.mock('@/lib/instagram/comment-catchup', () => {
  const answer = (name: string, value: unknown) => async (actor: { accountId: string }, ...args: unknown[]) => {
    if (h.fail) throw h.fail;
    h.calls.push([name, actor.accountId, ...args]);
    return value;
  };
  return {
    listCatchupRuns: answer('list', []),
    previewCatchup: answer('preview', { runId: RUN, total: 2, publicReply: false, sample: [], skipped: {}, expiresAt: 'x' }),
    startCatchup: answer('start', { id: RUN, status: 'queued' }),
  };
});

import { InstagramError } from '@/lib/instagram/errors';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET, POST } from './flows/[id]/comment-catchup/route';
import { POST as START } from './flows/[id]/comment-catchup/[runId]/start/route';

const url = (path = '') => `https://app.example.test/api/instagram/flows/${FLOW}/comment-catchup${path}`;
const list = (id = FLOW) => GET(new Request(url()), { params: Promise.resolve({ id }) });
const preview = (body: unknown = {}, id = FLOW) =>
  POST(new Request(url(), { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const start = (body: unknown = {}, runId = RUN, id = FLOW) =>
  START(new Request(url(`/${runId}/start`), { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id, runId }) });
const all = async () => [await list(), await preview(), await start()];

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_COMMENT_CATCHUP_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0, calls: [], fail: null });
  __resetRateLimitForTests();
});

it.each(['IG_COMMENT_CATCHUP_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  for (const res of await all()) {
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect((await res.json()).error).toBe('instagram_not_enabled');
  }
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('needs a session, an admin, and Origin/CSRF proof to act', async () => {
  h.signedIn = false;
  for (const res of await all()) {
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
  h.signedIn = true;
  for (const role of ['agent', 'viewer']) {
    h.role = role;
    for (const res of await all()) expect(res.status, role).toBe(403);
  }
  h.role = 'admin';
  h.mutationOk = false;
  for (const res of [await preview(), await start()]) expect(res.status).toBe(403);
  expect(h.calls).toEqual([]);
});

it('refuses malformed ids and bodies', async () => {
  for (const res of [await list('x'), await preview({}, 'x'), await start({}, 'x'), await start({}, RUN, 'x')]) {
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
  for (const body of [
    { flow_id: FLOW }, { media_ids: [] }, { media_ids: Array.from({ length: 11 }, (_, i) => String(i + 1)) }, { media_ids: ['18a'] },
    { media_ids: ['1'.repeat(33)] }, { instagram_account_id: 'nope' }, { public_reply: 'yes' }, [],
  ]) expect((await preview(body)).status, JSON.stringify(body)).toBe(400);
  expect((await start({ force: true })).status).toBe(400);
  expect(h.calls).toEqual([]);
});

it('previews, starts and lists for the session workspace, private and uncached', async () => {
  const body = { instagram_account_id: IG, media_ids: ['18', '19'], public_reply: true };
  const p = await preview(body);
  expect(p.status).toBe(200);
  const s = await start();
  expect([s.status, await s.json()]).toEqual([202, { id: RUN, status: 'queued' }]);
  const l = await list();
  expect([l.status, await l.json()]).toEqual([200, { runs: [] }]);
  for (const res of [p, s, l]) expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.calls).toEqual([['preview', ACCOUNT, FLOW, body], ['start', ACCOUNT, FLOW, RUN], ['list', ACCOUNT, FLOW]]);
});

it('maps the catch-up errors to 409 and limits the rate', async () => {
  for (const code of ['catchup_in_progress', 'catchup_expired', 'flow_not_eligible'] as const) {
    h.fail = new InstagramError(code);
    const res = code === 'flow_not_eligible' ? await preview() : await start();
    expect([res.status, (await res.json()).error]).toEqual([409, code]);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
  h.fail = new InstagramError('not_found');
  expect((await list()).status).toBe(404);
  h.fail = null;
  __resetRateLimitForTests();
  let previews = 0, starts = 0;
  for (let i = 0; i < 11; i++) { previews = (await preview()).status; starts = (await start()).status; }
  expect([previews, starts]).toEqual([429, 429]);
  const limited = await preview();
  expect(limited.headers.get('cache-control')).toBe('private, no-store');
});
