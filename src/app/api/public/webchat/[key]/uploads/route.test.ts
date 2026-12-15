import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP, calledAny, expectNoLeak, GATE, KEY, mocks, params, resetMocks, TOKEN } from '../../_lib/route-mocks';

const up = vi.hoisted(() => ({ ingest: vi.fn(), check: vi.fn(), limitIp: vi.fn(), limitVisitor: vi.fn() }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a),
  limitUploadIp: (...a: unknown[]) => up.limitIp(...a), limitUploadVisitor: (...a: unknown[]) => up.limitVisitor(...a) }));
vi.mock('@/lib/webchat/uploads', async (orig) => ({ ...(await orig<object>()), ingestWebchatUpload: (...a: unknown[]) => up.ingest(...a),
  checkUploadVisitor: (...a: unknown[]) => up.check(...a) }));

import { WebchatPublicError } from '@/lib/webchat/ingest';
import { UPLOAD_BODY_TIMEOUT_MS } from '@/lib/webchat/uploads';
import { POST } from './route';

const CLIENT_ID = '0f0f0f0f-0000-4000-8000-000000000001';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode('%PDF-1.7 hello');

function upload(body: Uint8Array | string, opts: { query?: string; headers?: Record<string, string>; length?: string | null } = {}) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const headers: Record<string, string> = { origin: APP, 'sec-fetch-site': 'same-origin', authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/octet-stream', ...(opts.headers ?? {}) };
  if (opts.length !== null) headers['content-length'] = opts.length ?? String(bytes.length);
  return POST(new Request(`${APP}/api/public/webchat/${KEY}/uploads${opts.query ?? `?client_message_id=${CLIENT_ID}`}`,
    { method: 'POST', body: bytes as Uint8Array<ArrayBuffer>, headers }), params());
}

beforeEach(() => {
  resetMocks();
  up.ingest.mockReset().mockResolvedValue({ messageId: MESSAGE_ID, at: new Date('2027-02-05T10:00:00Z'), duplicate: false });
  up.check.mockReset().mockResolvedValue(undefined);
  up.limitIp.mockReset().mockResolvedValue(null);
  up.limitVisitor.mockReset().mockResolvedValue(null);
  mocks.widgetGate.mockResolvedValue({ ...GATE, visitorUploads: true });
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', APP);
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/webchat/[key]/uploads (v1.2-w3)', () => {
  it('answers 404 before anything while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await upload(PNG)).status).toBe(404);
    expect(calledAny()).toBe(false);
    expect(up.ingest).not.toHaveBeenCalled();
  });

  it('stores a sniffed photo: 201, the type from the bytes and the named file, never a header', async () => {
    const res = await upload(PNG, { headers: { 'content-type': 'application/pdf', 'x-file-name': encodeURIComponent('My photo.png') } });
    expect(res.status).toBe(201);
    await expectNoLeak(res);
    expect(await res.json()).toEqual({ id: MESSAGE_ID, at: '2027-02-05T10:00:00.000Z', duplicate: false });
    expect(up.ingest).toHaveBeenCalledWith(expect.objectContaining({ accountId: GATE.accountId, widgetId: GATE.widgetId,
      clientMessageId: CLIENT_ID, mime: 'image/png', rawName: 'My photo.png' }));
  });

  it('a repeated client message id answers 200 duplicate', async () => {
    up.ingest.mockResolvedValueOnce({ messageId: MESSAGE_ID, at: new Date('2027-02-05T10:00:00Z'), duplicate: true });
    const res = await upload(PDF);
    expect(res.status).toBe(200);
    expect((await res.json()).duplicate).toBe(true);
  });

  it('refuses a foreign Origin, a missing or large Content-Length, an empty body and a bad client id', async () => {
    expect((await upload(PNG, { headers: { origin: 'https://evil.test' } })).status).toBe(403);
    expect((await upload(PNG, { length: null })).status).toBe(411);
    expect((await upload(PNG, { length: String(5 * 1024 * 1024 + 1) })).status).toBe(413);
    expect((await upload(new Uint8Array(), { length: '0' })).status).toBe(400);
    expect((await upload(PNG, { query: '?client_message_id=nope' })).status).toBe(400);
    expect((await upload(PNG, { query: '' })).status).toBe(400);
    expect(up.ingest).not.toHaveBeenCalled();
  });

  it('refuses a widget without uploads (403 uploads_off) and an unknown widget (404)', async () => {
    mocks.widgetGate.mockResolvedValue({ ...GATE, visitorUploads: false });
    const off = await upload(PNG);
    expect(off.status).toBe(403);
    expect(await off.json()).toEqual({ code: 'uploads_off' });
    mocks.widgetGate.mockResolvedValue(null);
    expect((await upload(PNG)).status).toBe(404);
    expect(up.ingest).not.toHaveBeenCalled();
  });

  it('needs the bearer token, and maps an unknown visitor to 401', async () => {
    expect((await upload(PNG, { headers: { authorization: '' } })).status).toBe(401);
    up.check.mockRejectedValueOnce(new WebchatPublicError('unauthorized'));
    expect((await upload(PNG)).status).toBe(401);
    expect(up.ingest).not.toHaveBeenCalled();
  });

  it('refuses SVG, HTML and other bytes with 415 whatever the header says', async () => {
    for (const body of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html><script>x</script></html>', 'plain text']) {
      const res = await upload(body, { headers: { 'content-type': 'image/png', 'x-file-name': 'a.png' } });
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ code: 'unsupported_type' });
    }
    expect(up.ingest).not.toHaveBeenCalled();
  });

  it('a body longer than its Content-Length is refused 413 by the counting reader', async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 10);
    big.set(PNG);
    expect((await upload(big, { length: '100' })).status).toBe(413);
  });

  it('per-IP limit answers 429 before the body is read; the per-visitor limit is passed to ingest', async () => {
    up.limitIp.mockResolvedValueOnce({ success: false, reset: Date.now() + 30_000 });
    const res = await upload(PNG);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
    expect(up.ingest).not.toHaveBeenCalled();
    await upload(PNG);
    const input = up.ingest.mock.calls[0][0] as { limit: () => Promise<unknown> };
    await input.limit();
    expect(up.limitVisitor).toHaveBeenCalledWith(GATE.widgetId, expect.stringMatching(/^[0-9a-f]{64}$/));
  });

  describe('upload slots', () => {
    /** A body that sends its first bytes and then never finishes. */
    const stalled = (ip: string) => {
      const pulled = vi.fn();
      const cancelled = vi.fn();
      const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(PNG), pull: () => { pulled(); return new Promise(() => undefined); }, cancel: cancelled }, { highWaterMark: 0 });
      const response = POST(new Request(`${APP}/api/public/webchat/${KEY}/uploads?client_message_id=${CLIENT_ID}`, { method: 'POST', body, duplex: 'half',
        headers: { origin: APP, 'sec-fetch-site': 'same-origin', authorization: `Bearer ${TOKEN}`, 'content-length': '1000', 'x-forwarded-for': ip } } as RequestInit), params());
      return { response, pulled, cancelled };
    };
    const from = (ip: string) => upload(PNG, { headers: { 'x-forwarded-for': ip } });
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('a body that never finishes answers 408 at the deadline and frees its slot', async () => {
      const held = ['10.0.0.1', '10.0.0.2', '10.0.0.3'].map(stalled);
      await vi.advanceTimersByTimeAsync(1);
      const busy = await from('10.0.0.4');
      expect(busy.status).toBe(503);
      expect(busy.headers.get('retry-after')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(UPLOAD_BODY_TIMEOUT_MS);
      for (const one of held) {
        const res = await one.response;
        expect(res.status).toBe(408);
        expect(await res.json()).toEqual({ code: 'timeout' });
        expect(one.cancelled).toHaveBeenCalled();
      }
      expect((await from('10.0.0.4')).status).toBe(201);
    });

    it('one IP holds one slot at a time; another visitor still gets through', async () => {
      const held = stalled('10.0.0.1');
      await vi.advanceTimersByTimeAsync(1);
      expect((await from('10.0.0.1')).status).toBe(503);
      expect((await from('10.0.0.2')).status).toBe(201);
      await vi.advanceTimersByTimeAsync(UPLOAD_BODY_TIMEOUT_MS);
      await held.response;
      expect((await from('10.0.0.1')).status).toBe(201);
    });

    it('an unknown token is refused before a slot is taken or the body read', async () => {
      up.check.mockRejectedValue(new WebchatPublicError('unauthorized'));
      const held = stalled('10.0.0.1');
      expect((await held.response).status).toBe(401);
      expect(held.pulled).not.toHaveBeenCalled();
    });
  });
});
