import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { collabRefusal, inviteGone, type CollabInvite } from './collab-invites';
import { answerCollabInvite, listCollabInvites, onConnection } from './graph';

const IG = '17841400000000001', TOKEN = 'test-only-token';
const PICTURE = 'https://scontent.cdninstagram.com/v/t51/1.jpg?x=1';
const fetchMock = vi.fn();
const answers = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const list = () => onConnection('unified', () => listCollabInvites(IG, TOKEN));
const invite = (media_id: string): CollabInvite => ({ media_id, owner: null, caption: null, picture_url: null });

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

describe('listCollabInvites', () => {
  it('reads the invites as Meta documents them', async () => {
    answers({ data: [{ media_id: '18078920227752107', media_owner_username: 'rose', caption: ' New ', media_url: PICTURE }], paging: { cursors: { before: 'a', after: 'b' } } });
    expect(await list()).toEqual({ invites: [{ media_id: '18078920227752107', owner: 'rose', caption: 'New', picture_url: PICTURE }], more: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://graph.facebook.com/v27.0/${IG}/collaboration_invites?limit=25`);
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('keeps a long id that comes as a number, and drops a row without an id', async () => {
    answers('{"data":[{"media_id":18078920227752107},{"caption":"x"},null]}');
    expect(await list()).toEqual({ invites: [invite('18078920227752107')], more: false });
  });

  it.each(['https://evil.example/1.jpg', 'http://scontent.cdninstagram.com/1.jpg', 'javascript:alert(1)', 'https://video.cdninstagram.com/reel.mp4?x=1', 7])(
    'shows no picture for %s', async (media_url) => {
      answers({ data: [{ media_id: '1', media_url }] });
      expect((await list()).invites[0].picture_url).toBeNull();
    });

  it('says when there are more', async () => {
    answers({ data: [{ media_id: '1' }], paging: { next: 'https://graph.facebook.com/next' } });
    expect((await list()).more).toBe(true);
    answers({ data: Array.from({ length: 25 }, (_, i) => ({ media_id: String(i + 1) })) });
    expect((await list()).more).toBe(true);
  });

  it('follows the next page once, with the cursor and never the address Meta names', async () => {
    const next = (after: string) => ({ next: `https://evil.example/?after=${after}`, cursors: { after } });
    answers({ data: [{ media_id: '1' }, { media_id: '2' }], paging: next('a b') });
    answers({ data: [{ media_id: '2' }, { media_id: '3' }], paging: { cursors: { after: 'c' } } });
    expect(await list()).toEqual({ invites: ['1', '2', '3'].map(invite), more: false });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['', '&after=a+b'].map((tail) => `https://graph.facebook.com/v27.0/${IG}/collaboration_invites?limit=25${tail}`));

    // A third page is not read.
    fetchMock.mockClear();
    answers({ data: [{ media_id: '1' }], paging: next('b') });
    answers({ data: [{ media_id: '2' }], paging: next('c') });
    expect(await list()).toEqual({ invites: ['1', '2'].map(invite), more: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A second page that fails leaves the first and proves nothing about the rest.
    for (const [body, status] of [[{ error: { code: 4 } }, 400], [{}, 200]] as const) {
      answers({ data: [{ media_id: '1' }], paging: next('b') });
      answers(body, status);
      expect(await list()).toEqual({ invites: [invite('1')], more: true });
    }
  });

  it('never takes an answer without a list for "no invites"', async () => {
    for (const body of [{}, { data: null }, 'null', '<html>']) {
      answers(body);
      await expect(list()).rejects.toThrow();
    }
    answers({ data: [] });
    expect(await list()).toEqual({ invites: [], more: false });
  });
});

describe('answerCollabInvite', () => {
  const answer = (accept: boolean, id = '18078920227752107') => onConnection('unified', () => answerCollabInvite(IG, TOKEN, id, accept));

  it('sends one answer, in the form Meta documents', async () => {
    for (const accept of [true, false]) {
      answers({ success: true });
      expect(await answer(accept)).toBe(true);
      const [url, init] = fetchMock.mock.lastCall!;
      expect(init.method).toBe('POST');
      expect(url).toBe(`https://graph.facebook.com/v27.0/${IG}/collaboration_invites?media_id=18078920227752107&accept=${accept}`);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is done only when Meta says so, and refuses a wrong id before asking', async () => {
    for (const body of [{ success: false }, { success: 'true' }, {}, 'null']) {
      answers(body);
      expect(await answer(true)).toBe(false);
    }
    fetchMock.mockClear();
    await expect(answer(true, '1/x')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it('only a whole list proves that an invite is gone', () => {
  expect(inviteGone({ invites: [invite('1')], more: false }, '2')).toBe(true);
  expect(inviteGone({ invites: [invite('1')], more: true }, '2')).toBe(false);
  expect(inviteGone({ invites: [invite('1')], more: false }, '1')).toBe(false);
});

it.each([
  [190, 400, 'reconnect'], [undefined, 401, 'reconnect'], [10, 403, 'no_permission'], [200, 403, 'no_permission'], [3, 400, 'no_permission'],
  [4, 403, 'busy'], [32, 400, 'busy'], [80002, 400, 'busy'], [undefined, 429, 'busy'], [100, 400, 'refused'], [24, 404, 'refused'], [999999, 400, 'refused'],
  [1, 400, null], [2, 400, null], [100, 500, null], [undefined, 503, null], [undefined, 408, null],
])('Meta code %s with HTTP %s means %s', (code, httpStatus, expected) => {
  expect(collabRefusal(new MetaApiError('x', { code, httpStatus }))).toBe(expected);
});
it('no answer at all is unclear', () => {
  for (const error of [new TypeError('fetch failed'), null, 'x']) expect(collabRefusal(error)).toBeNull();
});
