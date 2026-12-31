// v1.5-a, v3.2-e: where a message's file may be read from. media_url comes from a webhook, so every other address is refused.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ object: vi.fn(), mediaUrl: vi.fn(), rows: [] as unknown[] }));
vi.mock('@/lib/storage/server', () => ({ getPrivateObject: h.object, storageConfigured: () => true, isMissingObject: (e: Error) => e.message === 'missing' }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), getMediaUrl: h.mediaUrl }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (value: string) => value.replace('enc:', '') }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => h.rows }) }));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { MAX_AUDIO_BYTES } from '@/lib/ai/transcribe/audio';
import { loadMessageMedia, metaMediaUrl } from './load-message-media';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CDN = 'https://lookaside.fbsbx.com/ig/voice?id=1';
const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();
const load = (url: string) => loadMessageMedia(ACCOUNT, url).then((b) => Buffer.from(b).toString(), (e) => `!${e.code}`);
const sentAuth = () => fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization'));
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const object = (key: string, bucket = 'chat-media') => `/api/media/object?bucket=${bucket}&key=${encodeURIComponent(key)}`;

beforeEach(() => {
  h.object.mockReset().mockImplementation(async () => ({ body: new Response('stored').body, size: 6 }));
  h.mediaUrl.mockReset().mockResolvedValue({ url: 'https://lookaside.fbsbx.com/wa?mid=1' });
  h.rows = [{ id: 'n1', is_default: true, created_at: new Date(0), access_token: 'enc:tok-1' }];
  fetchMock.mockReset().mockImplementation(async () => new Response('audio'));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('addresses', () => {
  it.each([
    'http://lookaside.fbsbx.com/a', 'https://fbcdn.net.evil.example/a', 'https://evilfbcdn.net/a', 'https://127.0.0.1/a', 'https://169.254.169.254/latest',
    'https://fbcdn.net:8443/a', 'https://user:pass@fbcdn.net/a', 'file:///etc/passwd', 'not a url', '/api/whatsapp/media/12/../../x', '/api/whatsapp/media/abc',
  ])('refuses %s without a request', async (url) => {
    expect(metaMediaUrl(url)).toBeNull();
    expect(await load(url)).toBe('!media_missing');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads Meta's hosts without a token", async () => {
    expect(await load(CDN)).toBe('audio');
    expect(sentAuth()).toEqual([null]);
  });
});

describe('our storage', () => {
  it("reads this workspace's chat media only", async () => {
    expect(await load(object(`account-${ACCOUNT}/inbound/a.ogg`))).toBe('stored');
    h.object.mockClear();
    for (const url of [object(`account-${OTHER}/inbound/a.ogg`), object(`account-${ACCOUNT}/../account-${OTHER}/a.ogg`),
      object(`account-${ACCOUNT}/a.ogg`, 'flow-media'), '/api/media/object?bucket=chat-media']) expect(await load(url)).toBe('!media_missing');
    expect(h.object).not.toHaveBeenCalled();
  });

  it('tells a missing object from a storage outage', async () => {
    h.object.mockRejectedValueOnce(new Error('missing'));
    expect(await load(object(`account-${ACCOUNT}/a.ogg`))).toBe('!media_missing');
    h.object.mockRejectedValueOnce(new Error('down'));
    expect(await load(object(`account-${ACCOUNT}/a.ogg`))).toBe('!unavailable');
    h.object.mockResolvedValueOnce({ body: new Response('x').body, size: MAX_AUDIO_BYTES + 1 });
    expect(await load(object(`account-${ACCOUNT}/a.ogg`))).toBe('!too_large');
  });
});

describe("Meta's media endpoint", () => {
  const WA = '/api/whatsapp/media/123456';
  it('tries each distinct token and sends it only to the first host', async () => {
    h.rows = ['tok-1', 'tok-1', 'tok-2'].map((t, i) => ({ id: `n${i}`, is_default: i === 0, created_at: new Date(i), access_token: `enc:${t}` }));
    h.mediaUrl.mockRejectedValueOnce(new MetaApiError('no', { code: 100, subcode: 33, httpStatus: 400 } as never));
    fetchMock.mockResolvedValueOnce(redirect('https://scontent.fbcdn.net/v')).mockResolvedValueOnce(new Response('audio'));
    expect(await load(WA)).toBe('audio');
    expect(h.mediaUrl.mock.calls.map(([args]) => args)).toMatchObject([{ mediaId: '123456', accessToken: 'tok-1' }, { mediaId: '123456', accessToken: 'tok-2' }]);
    expect(sentAuth()).toEqual(['Bearer tok-2', null]);
  });

  it('tells an expired media id from an outage and from no number', async () => {
    h.mediaUrl.mockRejectedValueOnce(Object.assign(Object.create(MetaApiError.prototype), { httpStatus: 404 }));
    expect(await load(WA)).toBe('!media_expired');
    h.mediaUrl.mockRejectedValueOnce(Object.assign(Object.create(MetaApiError.prototype), { httpStatus: 503 }));
    expect(await load(WA)).toBe('!unavailable');
    h.mediaUrl.mockRejectedValueOnce(Object.assign(Object.create(MetaApiError.prototype), { httpStatus: 403, code: 10 }));
    expect(await load(WA)).toBe('!media_missing');
    h.rows = [];
    expect(await load(WA)).toBe('!media_missing');
  });
});

describe('redirects, size and time', () => {
  it('refuses a redirect to another host and more than two redirects', async () => {
    fetchMock.mockResolvedValueOnce(redirect('https://evil.example/a'));
    expect(await load(CDN)).toBe('!media_missing');
    expect(fetchMock).toHaveBeenCalledOnce();
    fetchMock.mockReset().mockImplementation(async () => redirect(CDN));
    expect(await load(CDN)).toBe('!media_missing');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([[403, 'media_expired'], [404, 'media_expired'], [410, 'media_expired'], [429, 'unavailable'], [502, 'unavailable'], [400, 'media_missing']])(
    'reads status %i as %s', async (status, code) => {
      fetchMock.mockResolvedValueOnce(new Response('x', { status }));
      expect(await load(CDN)).toBe(`!${code}`);
    });

  it('stops at 16 MB whatever Content-Length says', async () => {
    let sent = 0;
    const endless = () => new ReadableStream<Uint8Array>({ pull(c) { sent++; c.enqueue(new Uint8Array(1024 * 1024)); } });
    fetchMock.mockResolvedValueOnce(new Response(endless(), { headers: { 'content-length': '10' } }));
    expect(await load(CDN)).toBe('!too_large');
    expect(sent).toBeLessThan(20);
    fetchMock.mockResolvedValueOnce(new Response(endless(), { headers: { 'content-length': String(MAX_AUDIO_BYTES + 1) } }));
    expect(await load(CDN)).toBe('!too_large');
  });

  it('gives up after 30 seconds', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const result = load(CDN);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBe('!timeout');
    expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
  });

  it('stops the read from storage and the question for the address too', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    h.object.mockResolvedValueOnce({ body: new ReadableStream({ pull: () => new Promise(() => {}), cancel }), size: 6 });
    const stored = load(object(`account-${ACCOUNT}/a.ogg`));
    h.mediaUrl.mockImplementationOnce(() => new Promise(() => {}));
    const asked = load('/api/whatsapp/media/123456');
    await vi.advanceTimersByTimeAsync(30_000);
    expect([await stored, await asked]).toEqual(['!timeout', '!timeout']);
    expect(cancel).toHaveBeenCalled();
    expect([h.object.mock.calls[0][1].aborted, h.mediaUrl.mock.calls[0][0].signal.aborted]).toEqual([true, true]);
  });
});
