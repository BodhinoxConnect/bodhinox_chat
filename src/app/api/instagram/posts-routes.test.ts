// v3.3-d: the posts routes: switches before the session, members read, admins write, Origin/CSRF, ids, strict bodies and error answers.
// The services are mocked; src/lib/instagram/scheduled-posts.integration.test.ts runs them on PostgreSQL.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const ID = '44444444-4444-4444-8444-444444444444', FILE = '55555555-5555-4555-8555-555555555555';
const h = vi.hoisted(() => ({ role: 'admin', mutationOk: true, sessions: 0, calls: [] as unknown[][], fail: null as unknown, ranges: [] as unknown[], gone: false }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => { h.sessions++; return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }; },
  assertMutation: async () => { if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin'); },
}));
const service = vi.hoisted(() => (name: string, answer: unknown) => async (...args: unknown[]) => {
  if (h.fail) throw h.fail;
  h.calls.push([name, ...args.slice(1)]);
  return answer;
});
vi.mock('@/lib/instagram/posts', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/posts')>()),
  createPost: service('create', { id: 'p' }), changePost: service('change', { id: 'p' }), getPost: service('get', { id: 'p' }),
  listPosts: service('list', { posts: [] }), getPostFile: service('file', { contentType: 'video/mp4', byteSize: 100 }), listWaitingAutomations: service('automations', []),
}));
vi.mock('@/lib/instagram/scheduled-posts', () => ({ resolvePost: service('resolve', { id: 'p' }) }));
vi.mock('@/lib/storage/server', () => ({
  isMissingObject: () => h.gone,
  getPrivateObjectRange: async (key: string, range?: { start: number; end: number }) => {
    if (h.gone) throw new Error('NoSuchKey');
    h.ranges.push([key, range]);
    return { body: new Blob(['x'.repeat(range ? range.end - range.start + 1 : 100)]).stream(), length: undefined, contentRange: undefined };
  },
}));

import { PostError } from '@/lib/instagram/posts';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as list, POST as create } from './posts/route';
import { GET as one, PATCH as change } from './posts/[id]/route';
import { POST as resolve } from './posts/[id]/resolve/route';
import { GET as show } from './posts/media/[id]/route';
import { GET as automations } from './posts/automations/route';

const req = (query = '', body?: unknown, headers?: Record<string, string>) => new Request(`https://app.example.test/api/instagram/posts${query}`,
  { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), headers });
const ctx = (id = ID) => ({ params: Promise.resolve({ id }) });
const post = { instagram_account_id: ID, kind: 'picture', caption: 'Hi', files: [{ id: FILE, alt_text: null }], mode: 'now' };
const reads = () => [list(req()), one(req(), ctx()), show(req(), ctx(FILE))];
const writes = () => [create(req('', post)), change(req('', { version: 1, status: 'cancelled' }), ctx()), resolve(req('', { outcome: 'drop' }), ctx())];
const statuses = async (answers: Promise<Response>[]) => (await Promise.all(answers)).map((r) => r.status);

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ INSTAGRAM_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true', INSTAGRAM_APP_ID: '1234567890', INSTAGRAM_APP_SECRET: 'test-only-ig-secret',
    INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(k, v);
  Object.assign(h, { role: 'admin', mutationOk: true, sessions: 0, calls: [], fail: null, ranges: [], gone: false });
  __resetRateLimitForTests();
});

it('answers 503 before the session while Instagram is off; with only posting off the list and cancelling stay', async () => {
  vi.stubEnv('IG_PUBLISHING_ENABLED', '');
  expect(await statuses([...reads(), ...writes()])).toEqual([200, 200, 200, 503, 200, 200]);
  vi.stubEnv('INSTAGRAM_ENABLED', '');
  h.sessions = 0;
  expect(await statuses([...reads(), ...writes()])).toEqual([503, 503, 503, 503, 503, 503]);
  expect(h.sessions).toBe(0);
});

it('answers a workspace that IG_PUBLISHING_ACCOUNTS leaves out as with posting off', async () => {
  vi.stubEnv('IG_PUBLISHING_ACCOUNTS', ID);
  expect(await statuses([...reads(), ...writes()])).toEqual([200, 200, 200, 503, 200, 200]);
  expect(h.calls.map(([name]) => name)).not.toContain('create');
  vi.stubEnv('IG_PUBLISHING_ACCOUNTS', `${ID},${ACCOUNT}`);
  expect(await statuses(writes())).toEqual([201, 200, 200]);
});

it('lets every member read, and only admins with an Origin and CSRF proof write', async () => {
  h.role = 'viewer';
  expect(await statuses(reads())).toEqual([200, 200, 200]);
  for (const role of ['viewer', 'agent']) { h.role = role; expect(await statuses(writes())).toEqual([403, 403, 403]); }
  h.role = 'owner';
  h.mutationOk = false;
  expect(await statuses(writes())).toEqual([403, 403, 403]);
  expect(h.calls.map(([name]) => name)).toEqual(['list', 'get', 'file']);
});

it('refuses ids, filters and bodies it does not know', async () => {
  expect(await statuses([one(req(), ctx('x')), change(req('', { version: 1, status: 'cancelled' }), ctx('x')), resolve(req('', { outcome: 'drop' }), ctx('x')), show(req(), ctx('x'))])).toEqual([404, 404, 404, 404]);
  expect(await statuses(['?status=gone', '?page=-1', '?page=1e9', '?instagram_account_id=x'].map((q) => list(req(q))))).toEqual([400, 400, 400, 400]);
  const bad = [{ ...post, status: 'published' }, { ...post, mode: 'schedule' }, { ...post, scheduled_at: '2027-01-01T00:00:00Z' }, { ...post, kind: 'live' }, { ...post, caption: 'a\u0000b' },
    { ...post, files: [{ id: FILE }, { id: FILE.toUpperCase() }] }, { ...post, files: [{ id: FILE, container_id: '1' }] }, { ...post, mode: 'schedule', scheduled_at: 'tomorrow' }, '{', `"${'x'.repeat(70_000)}"`];
  expect(await statuses(bad.map((b) => create(req('', b))))).toEqual(bad.map(() => 400));
  const badChange = [{ version: 1 }, { caption: 'x' }, { version: 0, caption: 'x' }, { version: 1, status: 'published' }, { version: 1, status: 'cancelled', caption: 'x' }];
  expect(await statuses(badChange.map((b) => change(req('', b), ctx())))).toEqual(badChange.map(() => 400));
  const badAnswer = [{}, { outcome: 'send_again' }, { outcome: 'published', scheduled_at: '2027-01-01T00:00:00Z' }];
  expect(await statuses(badAnswer.map((b) => resolve(req('', b), ctx())))).toEqual(badAnswer.map(() => 400));
  expect(h.calls).toEqual([]);
});

it('hands the filters and the body to the service', async () => {
  await list(req(`?status=draft,needs_look&page=2&instagram_account_id=${ID}`));
  expect((await create(req('', post))).status).toBe(201);
  await change(req('', { version: 3, scheduled_at: '2027-05-01T10:00:00+05:30' }), ctx());
  await change(req('', { version: 4, mode: 'draft', scheduled_at: null }), ctx());
  await resolve(req('', { outcome: 'try_again' }), ctx());
  expect(h.calls).toEqual([
    ['list', { instagramAccountId: ID, statuses: ['draft', 'needs_look'], page: 2 }], ['create', post],
    ['change', ID, { version: 3, scheduled_at: '2027-05-01T10:00:00+05:30' }], ['change', ID, { version: 4, mode: 'draft', scheduled_at: null }], ['resolve', ID, 'try_again', undefined],
  ]);
});

it('takes an auto DM and a first comment, and only in their own form (v3.3-e)', async () => {
  const more = { auto_dm: { flow_id: ID, code: 'bx4k2p' }, first_comment: 'More in our bio' };
  expect((await create(req('', { ...post, ...more }))).status).toBe(201);
  expect((await change(req('', { version: 2, auto_dm: null, first_comment: null }), ctx())).status).toBe(200);
  expect(h.calls).toEqual([['create', { ...post, ...more }], ['change', ID, { version: 2, auto_dm: null, first_comment: null }]]);
  const bad = [{ auto_dm: ID }, { auto_dm: { flow_id: ID } }, { auto_dm: { flow_id: ID, code: '#bx4k2p' } }, { auto_dm: { ...more.auto_dm, trigger_index: 0 } }, { first_comment: 'a\u0000b' }, { first_comment_status: 'posted' }];
  expect(await statuses(bad.map((b) => create(req('', { ...post, ...b }))))).toEqual(bad.map(() => 400));
});

it('lists a range of at most 62 days, with both ends (v3.3-e)', async () => {
  const range = (from: string, to: string) => `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  expect((await list(req(range('2027-05-01T00:00:00+05:30', '2027-07-02T00:00:00+05:30')))).status).toBe(200);
  expect(h.calls).toEqual([['list', { instagramAccountId: null, statuses: [], page: 0, range: { from: new Date('2027-04-30T18:30:00Z'), to: new Date('2027-07-01T18:30:00Z') } }]]);
  const bad = [range('2027-05-01T00:00:00Z', '2027-07-02T00:00:01Z'), range('2027-05-02T00:00:00Z', '2027-05-02T00:00:00Z'), range('2027-05-03T00:00:00Z', '2027-05-02T00:00:00Z'),
    range('2027-05-01', '2027-05-02'), range('0000-01-01T00:00:00Z', '0000-01-02T00:00:00Z'), '?from=2027-05-01T00:00:00Z', '?to=2027-05-01T00:00:00Z', '?from=&to='];
  expect(await statuses(bad.map((q) => list(req(q))))).toEqual(bad.map(() => 400));
});

it('lists the waiting automations for every member while posting is on (v3.3-e)', async () => {
  const ask = (query: string) => automations(req(`/automations${query}`));
  h.role = 'viewer';
  const res = await ask(`?instagram_account_id=${ID}`);
  expect([res.status, res.headers.get('cache-control'), await res.json()]).toEqual([200, 'private, no-store', { automations: [] }]);
  expect(await statuses([ask(''), ask('?instagram_account_id=x')])).toEqual([400, 400]);
  vi.stubEnv('IG_PUBLISHING_ENABLED', '');
  h.sessions = 0;
  expect((await ask(`?instagram_account_id=${ID}`)).status).toBe(503);
  expect(h.sessions).toBe(0);
});

it('answers a refusal with its code and the post as it is now', async () => {
  h.fail = new PostError('version_changed', { id: 'p', version: 4 } as never);
  const res = await change(req('', { version: 3, caption: 'x' }), ctx());
  expect([res.status, res.headers.get('cache-control'), await res.json()]).toEqual([409, 'private, no-store', { error: 'version_changed', post: { id: 'p', version: 4 } }]);
  h.fail = new PostError('file_shape');
  expect((await create(req('', post))).status).toBe(400);
});

it('limits the writes of one person', async () => {
  const answers: number[] = [];
  for (let i = 0; i < 80; i++) answers.push((await create(req('', post))).status);
  expect(answers[0]).toBe(201);
  expect(answers.at(-1)).toBe(429);
});

describe('one file', () => {
  it('is sent whole or by one range, from the workspace\'s own key', async () => {
    const whole = await show(req(), ctx(FILE));
    expect([whole.status, whole.headers.get('content-type'), whole.headers.get('content-length'), whole.headers.get('x-content-type-options')]).toEqual([200, 'video/mp4', '100', 'nosniff']);
    const part = await show(req('', undefined, { range: 'bytes=10-19' }), ctx(FILE));
    expect([part.status, part.headers.get('content-range'), (await part.arrayBuffer()).byteLength]).toEqual([206, 'bytes 10-19/100', 10]);
    expect((await show(req('', undefined, { range: 'bytes=100-' }), ctx(FILE))).status).toBe(416);
    expect(h.ranges).toEqual([[`${ACCOUNT}/instagram-posts/account-${ACCOUNT}/posts/${FILE}`, undefined], [expect.any(String), { start: 10, end: 19 }]]);
  });
  it('is 404 when the storage no longer has it', async () => {
    h.gone = true;
    expect((await show(req(), ctx(FILE))).status).toBe(404);
  });
});
