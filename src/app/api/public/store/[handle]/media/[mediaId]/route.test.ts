// Backlog 302: a gallery video on the public media route: byte ranges, headers, its own rate budget, and that nothing else becomes a video.
// Storage is the real module over a mocked S3; who may open a file is linkPageFile's own test on PostgreSQL.
import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ file: vi.fn(), burst: vi.fn(), row: null as null | Record<string, unknown> }));
vi.mock('@/lib/commerce/link-page', () => ({ linkPageFile: h.file }));
vi.mock('@/lib/commerce/public-shop', async (original) => ({ ...(await original<object>()), withShownShop: async () => null }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, run: (tx: unknown) => unknown) => run({ $queryRaw: async () => (h.row ? [h.row] : []) }) }));
vi.mock('../../../../shop/_lib/public', async (original) => ({ ...(await original<object>()), burstAllowed: h.burst }));

import { GET } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', ID = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f', BYTES = 'abcdefghij';
const get = (range?: string) => GET(new Request(`https://app.test/api/public/store/veda/media/${ID}`, range === undefined ? {} : { headers: { range } }),
  { params: Promise.resolve({ handle: 'veda', mediaId: ID.toUpperCase() }) });
let send: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const [name, value] of [['S3_BUCKET', 'b'], ['S3_ENDPOINT', 'http://127.0.0.1:1'], ['S3_ACCESS_KEY_ID', 'test'], ['S3_SECRET_ACCESS_KEY', 'test']]) vi.stubEnv(name, value);
  h.row = { bucket: 'chat-media', object_key: `account-${ACCOUNT}/library/a.mp4`, content_type: 'video/mp4', byte_size: BigInt(BYTES.length) };
  h.file.mockReset().mockResolvedValue({ account: ACCOUNT, video: true });
  h.burst.mockReset().mockResolvedValue(true);
  send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: { input: { Range?: string } }) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range ?? '');
    const part = range ? BYTES.slice(Number(range[1]), Number(range[2]) + 1) : BYTES;
    return { Body: { transformToWebStream: () => new Response(part).body }, ContentLength: part.length, ...(range ? { ContentRange: `bytes ${range[1]}-${range[2]}/${BYTES.length}` } : {}) };
  }) as never);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const SAFE = { 'content-type': 'video/mp4', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'accept-ranges': 'bytes',
  'cache-control': 'public, max-age=31536000, immutable', 'cross-origin-resource-policy': 'same-origin' };

describe('GET /api/public/store/[handle]/media/[mediaId], a gallery video (backlog 302)', () => {
  it.each([['bytes=0-1', 'ab', 'bytes 0-1/10'], ['bytes=0-', BYTES, 'bytes 0-9/10'], ['bytes=8-500', 'ij', 'bytes 8-9/10']])('answers %s with 206 and that part', async (range, body, contentRange) => {
    const res = await get(range);
    expect(res.status).toBe(206);
    expect(Object.fromEntries(res.headers)).toMatchObject({ ...SAFE, 'content-range': contentRange, 'content-length': String(body.length) });
    expect(await res.text()).toBe(body);
  });

  it('answers a range past the end with 416 and reads nothing', async () => {
    const res = await get('bytes=10-');
    expect([res.status, res.headers.get('content-range'), res.headers.get('cache-control')]).toEqual([416, 'bytes */10', 'no-store']);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the whole file without a range, and for one it does not read', async () => {
    for (const range of [undefined, 'bytes=0-1,4-5', 'bytes=-3', 'items=0-1', 'bytes=5-2']) {
      const res = await get(range);
      expect(res.status, range).toBe(200);
      expect(Object.fromEntries(res.headers)).toMatchObject({ ...SAFE, 'content-length': '10' });
      expect(await res.text()).toBe(BYTES);
    }
  });

  it('counts videos in their own budget on top of the pictures\' one', async () => {
    await get('bytes=0-1');
    expect(h.burst.mock.calls.map((c) => c[0])).toEqual(['image', 'video']);
    h.burst.mockImplementation(async (scope: string) => scope !== 'video');
    expect((await get('bytes=0-1')).status).toBe(429);
    // A picture of the same page is still served.
    h.file.mockResolvedValue({ account: ACCOUNT, video: false });
    h.row = { ...h.row, content_type: 'image/png' };
    expect((await get()).status).toBe(200);
  });

  it('is the plain 404 when no open page names the file, it is gone, or it is not an MP4', async () => {
    h.file.mockResolvedValueOnce(null);
    expect((await get('bytes=0-1')).status).toBe(404);
    for (const type of ['video/webm', 'text/html', 'image/svg+xml', 'video/mp4; x=<script>']) { h.row = { ...h.row, content_type: type }; expect((await get('bytes=0-1')).status, type).toBe(404); }
    // Named as a picture: a video is never sent that way.
    h.file.mockResolvedValue({ account: ACCOUNT, video: false });
    h.row = { ...h.row, content_type: 'video/mp4' };
    expect((await get('bytes=0-1')).status).toBe(404);
    h.file.mockResolvedValue({ account: ACCOUNT, video: true });
    h.row = null;
    expect((await get('bytes=0-1')).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });
});
