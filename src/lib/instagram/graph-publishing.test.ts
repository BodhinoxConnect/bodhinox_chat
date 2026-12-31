// v3.3-d: the exact publishing calls for each login type and kind of post (Meta's Content Publishing guide, read 2026-12-26; not yet
// seen on a live account). The signed file links travel in the body only, and only publishContainer makes something public.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCarouselItem, createContainer, findPublishedPost, getContainerState, getPublishedPost, getPublishingLimit, InstagramGraphInputError,
  onConnection, publishContainer, type PublishContainer,
} from './graph';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

const IG = '17841400000000001';
const TOKEN = 'test-only-token';
const PIC = 'https://files.example.test/w/a?X-Amz-Signature=secret1';
const VID = 'https://files.example.test/w/b?X-Amz-Signature=secret2';
const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(json(body, status));
const last = () => {
  const [url, init] = fetchMock.mock.calls.at(-1)! as [string, RequestInit];
  return { url: new URL(url), method: init.method, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
};
const HOSTS = [
  ['unified', 'https://graph.facebook.com/v27.0'], ['facebook_page', 'https://graph.facebook.com/v26.0'], ['instagram_login', 'https://graph.instagram.com/v26.0'],
] as const;

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe.each(HOSTS)('publishing over %s', (kind, base) => {
  const on = <T>(run: () => Promise<T>) => onConnection(kind, run);

  it.each<[string, PublishContainer, Record<string, unknown>]>([
    ['a picture', { kind: 'picture', file: { type: 'picture', url: PIC, altText: ' A red shoe ' }, caption: 'New #shoe' },
      { image_url: PIC, alt_text: 'A red shoe', caption: 'New #shoe' }],
    ['a picture without words', { kind: 'picture', file: { type: 'picture', url: PIC }, caption: '  ' }, { image_url: PIC }],
    ['a reel', { kind: 'reel', file: { type: 'video', url: VID }, caption: 'Look', shareToFeed: false },
      { media_type: 'REELS', video_url: VID, caption: 'Look', share_to_feed: false }],
    ['a picture story', { kind: 'story', file: { type: 'picture', url: PIC, altText: 'left out' } }, { media_type: 'STORIES', image_url: PIC }],
    ['a video story', { kind: 'story', file: { type: 'video', url: VID } }, { media_type: 'STORIES', video_url: VID }],
    ['a carousel', { kind: 'carousel', children: ['11', '12'], caption: 'Both' }, { media_type: 'CAROUSEL', children: '11,12', caption: 'Both' }],
  ])('makes the container of %s', async (_name, post, body) => {
    // Meta may send the id as a number too large for JavaScript.
    fetchMock.mockResolvedValueOnce(new Response('{"id":17900000000000001}'));
    expect(await on(() => createContainer(IG, TOKEN, post))).toBe('17900000000000001');
    const call = last();
    expect(call.url.href).toBe(`${base}/${IG}/media`);
    expect(call.method).toBe('POST');
    expect(call.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });
    expect(call.body).toEqual(body);
  });

  it('makes carousel items, reads the state, publishes, and reads the limit', async () => {
    answer({ id: '11' });
    expect(await on(() => createCarouselItem(IG, TOKEN, { type: 'picture', url: PIC, altText: 'One' }))).toBe('11');
    expect(last()).toMatchObject({ method: 'POST', body: { image_url: PIC, alt_text: 'One', is_carousel_item: true } });
    answer({ id: '12' });
    await on(() => createCarouselItem(IG, TOKEN, { type: 'video', url: VID }));
    expect(last().body).toEqual({ media_type: 'VIDEO', video_url: VID, is_carousel_item: true });
    expect(last().url.href).toBe(`${base}/${IG}/media`);

    answer({ id: '900', status_code: 'IN_PROGRESS', status: 'In progress' });
    expect(await on(() => getContainerState('900', TOKEN))).toEqual({ state: 'IN_PROGRESS', errorCode: null });
    expect(last()).toMatchObject({ method: 'GET', body: undefined });
    expect(decodeURIComponent(last().url.href)).toBe(`${base}/900?fields=status_code,status`);

    answer({ id: '1800' });
    expect(await on(() => publishContainer(IG, TOKEN, '900'))).toEqual({ mediaId: '1800' });
    expect(last()).toMatchObject({ method: 'POST', body: { creation_id: '900' } });
    expect(last().url.href).toBe(`${base}/${IG}/media_publish`);

    answer({ data: [{ quota_usage: 3, config: { quota_total: 50, quota_duration: 86400 } }] });
    expect(await on(() => getPublishingLimit(IG, TOKEN))).toEqual({ used: 3, total: 50 });
    expect(decodeURIComponent(last().url.href)).toBe(`${base}/${IG}/content_publishing_limit?fields=config,quota_usage`);
    // No link and no token was ever part of an address.
    for (const [url] of fetchMock.mock.calls) expect(String(url)).not.toMatch(/secret|test-only-token/);
  });
});

describe('what the answers mean', () => {
  it('reads every container state, keeps only Meta\'s number of an error, and refuses a state it does not know', async () => {
    for (const state of ['FINISHED', 'PUBLISHED', 'EXPIRED']) {
      answer({ status_code: state, status: 'text 2207026' });
      expect(await getContainerState('900', TOKEN)).toEqual({ state, errorCode: null });
    }
    answer({ status_code: 'ERROR', status: 'Error: the video of customer X was refused, 2207026' });
    expect(await getContainerState('900', TOKEN)).toEqual({ state: 'ERROR', errorCode: '2207026' });
    answer({ status_code: 'ERROR' });
    expect(await getContainerState('900', TOKEN)).toEqual({ state: 'ERROR', errorCode: null });
    answer({ status_code: 'SOMETHING' });
    await expect(getContainerState('900', TOKEN)).rejects.toMatchObject({ httpStatus: 502 });
  });

  it('a publish accepted without an id is unclear (502), a refusal keeps only the codes', async () => {
    answer({ success: true });
    await expect(publishContainer(IG, TOKEN, '900')).rejects.toMatchObject({ httpStatus: 502 });
    answer({ error: { message: 'Private text', code: 9, error_subcode: 2207042 } }, 400);
    const error = await publishContainer(IG, TOKEN, '900').catch((e: unknown) => e as Error & { code?: number });
    expect(error).toMatchObject({ httpStatus: 400, code: 9, subcode: 2207042 });
    expect(String((error as Error).message)).not.toContain('Private');
  });

  it('says null for a limit Meta does not tell, never a number of our own', async () => {
    for (const body of [{}, { data: [] }, { data: [{ quota_usage: 1 }] }, { data: [{ quota_usage: '1', config: { quota_total: 50 } }] }]) {
      answer(body);
      expect(await getPublishingLimit(IG, TOKEN)).toBeNull();
    }
  });

  it('refuses bad input before any call', async () => {
    const long = 'x'.repeat(2201);
    const bad: (() => Promise<unknown>)[] = [
      () => createContainer('me', TOKEN, { kind: 'carousel', children: ['1', '2'] }),
      () => createContainer(IG, TOKEN, { kind: 'carousel', children: ['1'] }),
      () => createContainer(IG, TOKEN, { kind: 'carousel', children: Array(11).fill('1') }),
      () => createContainer(IG, TOKEN, { kind: 'carousel', children: ['1', '../2'] }),
      () => createContainer(IG, TOKEN, { kind: 'picture', file: { type: 'picture', url: 'http://files.example.test/a' } }),
      () => createContainer(IG, TOKEN, { kind: 'picture', file: { type: 'picture', url: PIC }, caption: long }),
      () => createContainer(IG, TOKEN, { kind: 'picture', file: { type: 'picture', url: PIC, altText: 'x'.repeat(1001) } }),
      () => publishContainer(IG, TOKEN, '900/x'),
      () => getContainerState('', TOKEN),
    ];
    for (const run of bad) await expect(run()).rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(fetchMock).not.toHaveBeenCalled();
    // 2,200 characters are counted as people see them, not as JavaScript does.
    answer({ id: '1' });
    await createContainer(IG, TOKEN, { kind: 'picture', file: { type: 'picture', url: PIC }, caption: '\u{1F600}'.repeat(2200) });
  });

  it('never publishes on staging', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    await expect(publishContainer(IG, TOKEN, '900')).rejects.toMatchObject({ name: 'StagingSendRefusedError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('finding the post an unclear publish became', () => {
  const since = new Date('2027-04-19T10:00:00.700Z');
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, caption: 'Hello\nthere', media_type: 'IMAGE', permalink: `https://www.instagram.com/p/${id}/`, timestamp: '2027-04-19T10:00:05+0000', ...over,
  });
  const find = (kind: PublishContainer['kind'] = 'picture', caption: string | null = 'Hello\r\nthere ') => findPublishedPost(IG, TOKEN, { kind, caption, since });

  it('takes the one post with the same caption, kind and a time from the start on', async () => {
    answer({ data: [row('1', { caption: 'Other' }), row('2'), row('3', { timestamp: '2027-04-19T09:59:59+0000' }), row('4', { media_type: 'VIDEO' }), row('bad/id'), null] });
    expect(await find()).toEqual({ mediaId: '2', permalink: 'https://www.instagram.com/p/2/', publishedAt: '2027-04-19T10:00:05.000Z' });
    expect(last().url.pathname).toBe(`/v26.0/${IG}/media`);
    // Meta's time has whole seconds: one in the second of the start still counts.
    answer({ data: [row('5', { timestamp: '2027-04-19T10:00:00+0000', permalink: 'https://evil.example.test/p/5' })] });
    expect(await find()).toMatchObject({ mediaId: '5', permalink: null });
  });

  it('says null for none and for two that fit', async () => {
    answer({ data: [] });
    expect(await find()).toBeNull();
    answer({ data: [row('1'), row('2')] });
    expect(await find()).toBeNull();
  });

  it('looks for a story among the stories, which have no caption', async () => {
    answer({ data: [row('7', { caption: undefined, media_type: 'VIDEO' })] });
    expect(await find('story', null)).toMatchObject({ mediaId: '7' });
    expect(last().url.pathname).toBe(`/v26.0/${IG}/stories`);
  });

  it('reads the link and time of a known post', async () => {
    answer(row('9'));
    expect(await getPublishedPost('9', TOKEN)).toEqual({ permalink: 'https://www.instagram.com/p/9/', publishedAt: '2027-04-19T10:00:05.000Z' });
    expect(decodeURIComponent(last().url.search)).toBe('?fields=id,permalink,timestamp');
  });
});
