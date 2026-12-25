// igp-d: the comment moderation routes. While the switch is off they answer 503 before any session or database work;
// then session, Origin/CSRF, admin role, ids, strict bodies and rate limits, and only then the service (mocked here;
// src/lib/instagram/comment-moderation.integration.test.ts runs it on PostgreSQL).
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const IG = '44444444-4444-4444-8444-444444444444';
const ACTION = vi.hoisted(() => '77777777-7777-4777-8777-777777777777');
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
vi.mock('@/lib/instagram/comment-moderation', () => {
  class CommentModerationError extends Error { constructor(readonly code: string) { super(code); } }
  const answer = (name: string, value: unknown) => async (actor: { accountId: string }, ...args: unknown[]) => {
    if (h.fail) throw h.fail;
    h.calls.push([name, actor.accountId, ...args]);
    return value;
  };
  return {
    CommentModerationError,
    listModerationComments: answer('list', { comments: [], next: null, commentsEnabled: null, actions: [] }),
    requestCommentAction: answer('request', { id: ACTION, status: 'queued' }),
    getCommentAction: answer('get', { id: ACTION, status: 'done' }),
  };
});

import { CommentModerationError } from '@/lib/instagram/comment-moderation';
import { InstagramError } from '@/lib/instagram/errors';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as list } from './accounts/[id]/comments/route';
import { POST } from './accounts/[id]/comment-actions/route';
import { GET as state } from './accounts/[id]/comment-actions/[actionId]/route';

const url = (path: string) => `https://app.example.test/api/instagram/accounts/${IG}/${path}`;
const getList = (query = '?media_id=18', id = IG) => list(new Request(url(`comments${query}`)), { params: Promise.resolve({ id }) });
const post = (body: unknown, id = IG) =>
  POST(new Request(url('comment-actions'), { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const getState = (actionId = ACTION, id = IG) => state(new Request(url(`comment-actions/${actionId}`)), { params: Promise.resolve({ id, actionId }) });
const HIDE = { action: 'hide', media_id: '18', comment_id: '17' };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0, calls: [], fail: null });
  __resetRateLimitForTests();
});

it.each(['INSTAGRAM_COMMENT_MODERATION_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  for (const res of [await getList(), await post(HIDE), await getState()]) {
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('instagram_not_enabled');
  }
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('needs a session and an admin, and Origin/CSRF proof to act', async () => {
  h.signedIn = false;
  for (const res of [await getList(), await post(HIDE), await getState()]) expect(res.status).toBe(401);
  h.signedIn = true;
  for (const role of ['agent', 'viewer']) {
    h.role = role;
    for (const res of [await getList(), await post(HIDE), await getState()]) expect(res.status, role).toBe(403);
  }
  h.role = 'admin';
  h.mutationOk = false;
  expect((await post(HIDE)).status).toBe(403);
  expect(h.calls).toEqual([]);
});

it('refuses malformed ids and bodies', async () => {
  for (const res of [await getList('?media_id=18', 'x'), await post(HIDE, 'x'), await getState('x'), await getState(ACTION, 'x')]) expect(res.status).toBe(404);
  for (const query of ['', '?media_id=abc', `?media_id=${'1'.repeat(33)}`]) expect((await getList(query)).status, query).toBe(400);
  for (const body of [
    {}, { action: 'block' }, { ...HIDE, media_id: 'x' }, { ...HIDE, comment_id: '1/2' }, { ...HIDE, account_id: ACCOUNT }, { action: 'hide', media_id: '18' },
    { ...HIDE, action: 'reply', text: '' }, { ...HIDE, action: 'reply', text: '   ' }, { ...HIDE, action: 'reply', text: 'x'.repeat(2201) }, { ...HIDE, action: 'reply' },
    { ...HIDE, action: 'delete' }, { ...HIDE, action: 'delete', confirm: false }, { ...HIDE, action: 'delete', confirm: 'true' },
    { action: 'comments_off', media_id: '18', comment_id: '17' },
  ]) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
  expect(h.calls).toEqual([]);
  // The cursor is checked by the Graph client.
  h.fail = new InstagramError('invalid_request');
  expect((await getList('?media_id=18&after=a%20b')).status).toBe(400);
});

it('queues each action for the session workspace with 202, private and uncached', async () => {
  const bodies: [unknown, unknown][] = [
    [{ ...HIDE, action: 'reply', text: 'Thanks' }, { action: 'reply', mediaId: '18', commentId: '17', text: 'Thanks' }],
    [HIDE, { action: 'hide', mediaId: '18', commentId: '17' }],
    [{ ...HIDE, action: 'unhide' }, { action: 'unhide', mediaId: '18', commentId: '17' }],
    [{ ...HIDE, action: 'delete', confirm: true }, { action: 'delete', mediaId: '18', commentId: '17' }],
    [{ action: 'comments_off', media_id: '18' }, { action: 'comments_off', mediaId: '18' }],
    [{ action: 'comments_on', media_id: '18' }, { action: 'comments_on', mediaId: '18' }],
  ];
  for (const [body] of bodies) {
    const res = await post(body);
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ id: ACTION, status: 'queued' });
  }
  expect(h.calls).toEqual(bodies.map(([, input]) => ['request', ACCOUNT, IG, input]));
});

it('reads the list and one action, uncached', async () => {
  for (const res of [await getList('?media_id=18&after=QVFIU'), await getState()]) {
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
  expect(h.calls).toEqual([['list', ACCOUNT, IG, '18', 'QVFIU'], ['get', ACCOUNT, IG, ACTION]]);
});

it('maps failures and limits the rate', async () => {
  h.fail = new CommentModerationError('action_in_progress');
  const busy = await post(HIDE);
  expect([busy.status, await busy.json()]).toEqual([409, { error: 'action_in_progress' }]);
  h.fail = new InstagramError('not_found');
  expect((await getState()).status).toBe(404);
  h.fail = null;
  let reads = 0, writes = 0;
  for (let i = 0; i < 32; i++) { reads = (await getList()).status; writes = (await post(HIDE)).status; }
  expect([reads, writes]).toEqual([429, 429]);
});
