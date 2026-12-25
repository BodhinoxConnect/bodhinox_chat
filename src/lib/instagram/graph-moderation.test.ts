// igp-d: the comment moderation Graph calls. Host, version, path and query per connection kind, ambiguous answers as a
// 502 (dispatchOnce then records 'unknown'), defensive parsing, and staging's ig:comments guard.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  deleteComment, getMediaCommentsEnabled, InstagramGraphInputError, listMediaComments, onConnection, setCommentHidden, setMediaCommentsEnabled,
} from './graph';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

const TOKEN = 'test-only-token', COMMENT = '1700001', MEDIA = '1800001';
const FIELDS = 'id,text,timestamp,username,hidden,like_count,from,replies{id,text,timestamp,username,hidden,from}';
const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  answer({ success: true, id: MEDIA, data: [] });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const CALLS: [string, () => Promise<unknown>, string, string, Record<string, string>][] = [
  ['list', () => listMediaComments(MEDIA, TOKEN, 'QVFIUx'), 'GET', `${MEDIA}/comments`, { fields: FIELDS, limit: '25', after: 'QVFIUx' }],
  ['state', () => getMediaCommentsEnabled(MEDIA, TOKEN), 'GET', MEDIA, { fields: 'id,is_comment_enabled' }],
  ['hide', () => setCommentHidden(COMMENT, TOKEN, true), 'POST', COMMENT, { hide: 'true' }],
  ['unhide', () => setCommentHidden(COMMENT, TOKEN, false), 'POST', COMMENT, { hide: 'false' }],
  ['delete', () => deleteComment(COMMENT, TOKEN), 'DELETE', COMMENT, {}],
  ['comments off', () => setMediaCommentsEnabled(MEDIA, TOKEN, false), 'POST', MEDIA, { comment_enabled: 'false' }],
  ['comments on', () => setMediaCommentsEnabled(MEDIA, TOKEN, true), 'POST', MEDIA, { comment_enabled: 'true' }],
];
const HOSTS = [
  ['instagram_login', 'graph.instagram.com', 'v26.0'], ['facebook_page', 'graph.facebook.com', 'v26.0'], ['unified', 'graph.facebook.com', 'v27.0'],
] as const;

describe('requests', () => {
  for (const [kind, host, version] of HOSTS) {
    it.each(CALLS)(`%s on ${kind}`, async (_name, call, method, path, query) => {
      await onConnection(kind, call);
      const [raw, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const url = new URL(raw);
      expect([init.method, url.host, url.pathname, Object.fromEntries(url.searchParams)]).toEqual([method, host, `/${version}/${path}`, query]);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      expect(raw).not.toContain(TOKEN);
    });
  }

  it('checks ids and the cursor before any request', async () => {
    for (const call of [
      () => listMediaComments('1/../me', TOKEN), () => listMediaComments(MEDIA, TOKEN, 'a b&c'), () => getMediaCommentsEnabled('x', TOKEN),
      () => setCommentHidden('', TOKEN, true), () => deleteComment('12a', TOKEN), () => setMediaCommentsEnabled('-1', TOKEN, true),
    ]) await expect(call()).rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('answers', () => {
  const writes = [() => setCommentHidden(COMMENT, TOKEN, true), () => deleteComment(COMMENT, TOKEN), () => setMediaCommentsEnabled(MEDIA, TOKEN, false)];

  it('treats anything but success: true as ambiguous (502)', async () => {
    for (const body of [{ success: false }, {}, { success: 'true' }, null]) {
      answer(body);
      for (const write of writes) await expect(write()).rejects.toMatchObject({ name: 'MetaApiError', httpStatus: 502 });
    }
  });

  it('keeps Meta\'s code but never its text', async () => {
    answer({ error: { message: 'private customer words', code: 100 } }, 400);
    const error = await deleteComment(COMMENT, TOKEN).catch((e) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error).toMatchObject({ httpStatus: 400, code: 100 });
    expect(`${error.message}${JSON.stringify(error)}`).not.toContain('private');
  });

  it('reads comments defensively', async () => {
    answer({
      data: [
        { id: '1', text: 'x'.repeat(3000), username: 'fan', hidden: true, like_count: 3, from: { id: '99' }, timestamp: '2026-12-01T10:00:00+0000',
          replies: { data: [{ id: 'bad' }, ...Array.from({ length: 30 }, (_, i) => ({ id: String(500 + i), text: 'r' }))] } },
        { id: 'nope', text: 'dropped' }, null, { id: '2' },
      ],
      paging: { cursors: { after: 'QVFIUnext' }, next: 'https://graph.example.test/next' },
    });
    const { comments, next } = await listMediaComments(MEDIA, TOKEN);
    expect(next).toBe('QVFIUnext');
    expect(comments.map((c) => c.id)).toEqual(['1', '2']);
    expect(comments[0]).toMatchObject({ username: 'fan', hidden: true, likeCount: 3, fromId: '99', timestamp: '2026-12-01T10:00:00.000Z' });
    expect(comments[0].text).toHaveLength(2200);
    expect(comments[0].replies).toHaveLength(24);
    expect(comments[1]).toEqual({ id: '2', text: null, username: null, fromId: null, hidden: null, timestamp: null, likeCount: null, replies: [] });

    // At most one page; the last page has a cursor but no next link.
    answer({ data: Array.from({ length: 40 }, (_, i) => ({ id: String(i + 1) })), paging: { cursors: { after: 'QVFIUnext' } } });
    const last = await listMediaComments(MEDIA, TOKEN);
    expect(last.comments).toHaveLength(25);
    expect(last.next).toBeNull();
  });

  it('reads whether a post takes comments, null when Meta does not say', async () => {
    answer({ id: MEDIA, is_comment_enabled: false });
    expect(await getMediaCommentsEnabled(MEDIA, TOKEN)).toBe(false);
    answer({ id: MEDIA });
    expect(await getMediaCommentsEnabled(MEDIA, TOKEN)).toBeNull();
  });

  it('staging refuses the writes without ig:comments, before any request', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', 'ig:222');
    for (const write of writes) await expect(write()).rejects.toBeInstanceOf(StagingSendRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', 'ig:comments');
    for (const write of writes) await write();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
