// igp-a: the account settings route. While the switch is off it answers 503 before any session or database work; then
// session, Origin/CSRF, admin role, id and a strict body, and only then the service (mocked here;
// src/lib/instagram/thread-replies.integration.test.ts runs it on PostgreSQL).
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
vi.mock('@/lib/instagram/automation-settings', async (actual) => ({
  automationSettingsOn: (await actual<typeof import('@/lib/instagram/automation-settings')>()).automationSettingsOn,
  getAutomationSettings: async (actor: { accountId: string; role: string }, id: string) => {
    if (h.fail) throw h.fail;
    h.calls.push(['get', actor.accountId, actor.role, id]);
    return { instagramAccountId: id, ignoreThreadReplies: true };
  },
  updateAutomationSettings: async (actor: { accountId: string }, id: string, patch: { ignoreThreadReplies?: boolean }) => {
    if (h.fail) throw h.fail;
    h.calls.push(['update', actor.accountId, id, patch]);
    return { instagramAccountId: id, ignoreThreadReplies: patch.ignoreThreadReplies };
  },
}));

import { InstagramError } from '@/lib/instagram/errors';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET, PATCH } from './accounts/[id]/settings/route';

const req = (method = 'GET', body?: unknown) =>
  new Request(`https://app.example.test/api/instagram/accounts/${IG}/settings`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id = IG) => ({ params: Promise.resolve({ id }) });
const good = { ignore_thread_replies: false };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', '');
  vi.stubEnv('INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED', '');
  vi.stubEnv('IG_PUBLIC_REPLY_V2_ENABLED', '');
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0, calls: [], fail: null });
  __resetRateLimitForTests();
});

it.each(['INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  for (const res of [await GET(req(), ctx()), await PATCH(req('PATCH', good), ctx())]) {
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('instagram_not_enabled');
  }
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('opens with only the owner limits on (igp-b)', async () => {
  vi.stubEnv('INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED', '');
  vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
  expect((await GET(req(), ctx())).status).toBe(200);
  const body = { dm_hourly_limit: 2, public_reply_hourly_limit: 700, public_reply_post_limit: 1000, public_reply_every_n: null };
  expect((await PATCH(req('PATCH', body), ctx())).status).toBe(200);
  expect(h.calls[1]).toEqual(['update', ACCOUNT, IG, { dmHourlyLimit: 2, publicReplyHourlyLimit: 700, publicReplyPostLimit: 1000, publicReplyEveryN: null }]);
});

it('opens with only the public reply switch on, and takes 1 to 5 wordings (v3.3-a)', async () => {
  vi.stubEnv('INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED', '');
  vi.stubEnv('IG_PUBLIC_REPLY_V2_ENABLED', 'true');
  expect((await GET(req(), ctx())).status).toBe(200);
  for (const value of [0, 6, 2.5, '3', null]) expect((await PATCH(req('PATCH', { public_reply_min_wordings: value }), ctx())).status).toBe(400);
  expect((await PATCH(req('PATCH', { public_reply_min_wordings: 5 }), ctx())).status).toBe(200);
  expect(h.calls[1]).toEqual(['update', ACCOUNT, IG, { publicReplyMinWordings: 5 }]);
});

it('opens with only the hiding rules on, and they need comment moderation (igp-e)', async () => {
  vi.stubEnv('INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED', '');
  vi.stubEnv('INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED', 'true');
  const body = { auto_hide_links: true, auto_hide_words: ['spam'], auto_hide_ai_spam: false };
  vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', '');
  expect((await PATCH(req('PATCH', body), ctx())).status).toBe(503);
  vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', 'true');
  expect((await GET(req(), ctx())).status).toBe(200);
  expect((await PATCH(req('PATCH', body), ctx())).status).toBe(200);
  expect(h.calls[1]).toEqual(['update', ACCOUNT, IG, { autoHideLinks: true, autoHideWords: ['spam'], autoHideAiSpam: false }]);
  expect((await PATCH(req('PATCH', { auto_hide_hourly_limit: 50 }), ctx())).status).toBe(200);
  expect(h.calls[2]).toEqual(['update', ACCOUNT, IG, { autoHideHourlyLimit: 50 }]);
  h.calls = [];
  for (const value of [0, 1001, 1.5, '50', null]) expect((await PATCH(req('PATCH', { auto_hide_hourly_limit: value }), ctx())).status).toBe(400);
  for (const bad of [{ auto_hide_links: 'true' }, { auto_hide_words: 'spam' }, { auto_hide_words: [1] }, { auto_hide_words: ['x'.repeat(201)] },
    { auto_hide_words: Array(1001).fill('spam') }, { auto_hide_ai_spam: null }]) expect((await PATCH(req('PATCH', bad), ctx())).status).toBe(400);
  h.role = 'agent';
  expect((await PATCH(req('PATCH', body), ctx())).status).toBe(403);
  h.role = 'admin';
  h.mutationOk = false;
  expect((await PATCH(req('PATCH', body), ctx())).status).toBe(403);
  expect(h.calls).toEqual([]);
});

it.each([['dm_hourly_limit', 701], ['public_reply_hourly_limit', 701], ['public_reply_post_limit', 1001], ['public_reply_every_n', 101]])(
  'PATCH refuses %s outside its range', async (key, above) => {
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    for (const value of [above, 0, -1, 1.5, '5', true]) expect((await PATCH(req('PATCH', { [key]: value }), ctx())).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

it('GET is open to any member of the session workspace, uncached, and refuses a signed-out caller', async () => {
  h.role = 'viewer';
  const res = await GET(req(), ctx());
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ settings: { instagramAccountId: IG, ignoreThreadReplies: true } });
  expect(h.calls).toEqual([['get', ACCOUNT, 'viewer', IG]]);
  h.signedIn = false;
  expect((await GET(req(), ctx())).status).toBe(401);
});

it('PATCH needs Origin/CSRF proof and an admin', async () => {
  h.mutationOk = false;
  expect((await PATCH(req('PATCH', good), ctx())).status).toBe(403);
  h.mutationOk = true;
  for (const role of ['agent', 'viewer']) {
    h.role = role;
    expect((await PATCH(req('PATCH', good), ctx())).status).toBe(403);
  }
  expect(h.calls).toEqual([]);
});

it('PATCH refuses an empty body, a value that is not a boolean and an unknown key', async () => {
  for (const body of [undefined, {}, null, { ignore_thread_replies: 'false' }, { ignore_thread_replies: null }, { ...good, more: 1 }]) {
    const res = await PATCH(req('PATCH', body), ctx());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_request');
  }
  expect(h.calls).toEqual([]);
});

it('PATCH passes the change to the service for the session workspace', async () => {
  const res = await PATCH(req('PATCH', good), ctx());
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.calls).toEqual([['update', ACCOUNT, IG, { ignoreThreadReplies: false }]]);
});

it('answers 404 for a malformed id and maps service refusals', async () => {
  expect((await GET(req(), ctx('x'))).status).toBe(404);
  expect((await PATCH(req('PATCH', good), ctx('x'))).status).toBe(404);
  expect(h.calls).toEqual([]);
  for (const [code, status] of [['not_found', 404], ['instagram_account_disconnected', 409], ['forbidden', 403]] as const) {
    h.fail = new InstagramError(code);
    const res = await PATCH(req('PATCH', good), ctx());
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
});
