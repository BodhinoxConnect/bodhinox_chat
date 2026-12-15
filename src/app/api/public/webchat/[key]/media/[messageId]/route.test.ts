import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP, calledAny, GATE, KEY, mocks, resetMocks } from '../../../_lib/route-mocks';

const md = vi.hoisted(() => ({ rows: [] as unknown[], getMedia: vi.fn(), limitMedia: vi.fn(), queried: 0 }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitMedia: (...a: unknown[]) => md.limitMedia(...a) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: async () => { md.queried += 1; return md.rows; } }),
}));
vi.mock('@/lib/storage/server', () => ({ getMedia: (...a: unknown[]) => md.getMedia(...a) }));

import { signWebchatMedia, webchatMediaExpiry } from '@/lib/webchat/media-url';
import { GET } from './route';

const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const OBJECT_KEY = `account-${GATE.accountId}/webchat/v/${MESSAGE_ID}.png`;
const MEDIA_URL = `/api/media/object?bucket=chat-media&key=${encodeURIComponent(OBJECT_KEY)}`;

function link(opts: { e?: number; s?: string; messageId?: string } = {}) {
  const messageId = opts.messageId ?? MESSAGE_ID;
  const e = opts.e ?? webchatMediaExpiry();
  const s = opts.s ?? signWebchatMedia(GATE.widgetId, messageId, e);
  return GET(new Request(`${APP}/api/public/webchat/${KEY}/media/${messageId}?e=${e}&s=${s}`),
    { params: Promise.resolve({ key: KEY, messageId }) });
}
const body = (mime: string) => ({ object: { Body: { transformToWebStream: () => new Blob(['data']).stream() } }, contentType: mime });

beforeEach(() => {
  resetMocks();
  md.rows = [{ media_url: MEDIA_URL, content_type: 'image' }];
  md.queried = 0;
  md.getMedia.mockReset().mockResolvedValue(body('image/png'));
  md.limitMedia.mockReset().mockReturnValue(null);
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', APP);
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] GET /api/public/webchat/[key]/media/[messageId] (v1.2-w3)', () => {
  it('answers 404 before anything while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await link()).status).toBe(404);
    expect(calledAny()).toBe(false);
    expect(md.queried).toBe(0);
  });

  it('serves an image inline with nosniff, a sandbox CSP and a private cache', async () => {
    const res = await link();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('content-disposition')).toBe('inline');
    expect(res.headers.get('cache-control')).toBe('private, max-age=600');
    expect(md.getMedia).toHaveBeenCalledWith({ accountId: GATE.accountId, role: 'owner' }, 'chat-media', OBJECT_KEY);
  });

  it('serves a PDF as a download', async () => {
    md.getMedia.mockResolvedValue(body('application/pdf'));
    expect((await link()).headers.get('content-disposition')).toBe('attachment; filename="file.pdf"');
  });

  it('checks the signature before any read: forged, other message, expired or missing', async () => {
    const e = webchatMediaExpiry();
    for (const res of [
      await link({ s: 'A'.repeat(22) }),
      await link({ s: signWebchatMedia(GATE.widgetId, '55555555-5555-4555-8555-555555555555', e) }),
      await link({ e: Math.floor(Date.now() / 1000) - 10, s: signWebchatMedia(GATE.widgetId, MESSAGE_ID, Math.floor(Date.now() / 1000) - 10) }),
      await link({ s: '' }),
    ]) expect(res.status).toBe(404);
    expect(md.queried).toBe(0);
    expect(md.getMedia).not.toHaveBeenCalled();
  });

  it('the same 404 for an unknown widget, a message not found, a foreign object or an unsafe stored type', async () => {
    mocks.widgetGate.mockResolvedValueOnce(null);
    expect((await link()).status).toBe(404);
    md.rows = [];
    expect((await link()).status).toBe(404);
    md.rows = [{ media_url: `/api/media/object?bucket=chat-media&key=${encodeURIComponent('account-99999999-9999-4999-8999-999999999999/x.png')}`, content_type: 'image' }];
    expect((await link()).status).toBe(404);
    md.rows = [{ media_url: 'https://cdn.example.com/x.png', content_type: 'image' }];
    expect((await link()).status).toBe(404);
    md.rows = [{ media_url: MEDIA_URL, content_type: 'image' }];
    for (const mime of ['image/svg+xml', 'text/html', 'video/mp4']) {
      md.getMedia.mockResolvedValueOnce(body(mime));
      expect((await link()).status).toBe(404);
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    md.getMedia.mockRejectedValueOnce(new Error('NoSuchKey account-secret'));
    expect((await link()).status).toBe(404);
    expect(JSON.stringify(error.mock.calls)).not.toContain('account-secret');
    error.mockRestore();
  });

  it('rate limits per widget key with 429', async () => {
    md.limitMedia.mockReturnValueOnce({ success: false, reset: Date.now() + 5000 });
    expect((await link()).status).toBe(429);
    expect(md.queried).toBe(0);
  });
});
