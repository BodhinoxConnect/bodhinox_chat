import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  limited: false,
  fail: false,
  /** Everything that touched a database, in order. */
  db: [] as string[],
  stored: [] as { source: string; calls: Record<string, unknown>[] }[],
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string) => {
    h.db.push(`rate:${key}`);
    return { success: !h.limited, remaining: 0, reset: Date.now() + 1000, limit: 3000 };
  },
  rateLimitResponse: () => new Response('limited', { status: 429 }),
}));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => { h.db.push('worker'); throw new Error('the route test has no database'); },
  getAuthPrisma: () => { h.db.push('auth'); throw new Error('the route test has no database'); },
  getPrisma: () => { h.db.push('app'); throw new Error('the route test has no database'); },
}));
vi.mock('@/lib/voice/provider-receipts', async (original) => ({
  ...(await original<typeof import('@/lib/voice/provider-receipts')>()),
  persistProviderReceipts: async (source: string, calls: Record<string, unknown>[]) => {
    h.db.push('store');
    if (h.fail) throw new Error('db down: +919812345678');
    h.stored.push({ source, calls });
    return calls.length;
  },
}));

import { plivoSignatureV3 } from '@/lib/voice/telephony/plivo-signature';
import { POST } from './route';

// Not a real token.
const TOKEN = 'test-plivo-token-000000000000000000000000';
const ORIGIN = 'https://app.example.test';
const ADDRESS = `${ORIGIN}/api/voice/hooks/plivo?v=1`;
const NONCE = 'nonce-0123456789';
const HANGUP: Record<string, string> = {
  Event: 'Hangup', CallUUID: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', Direction: 'inbound', From: '+919812345678', To: '+918012345678',
  StartTime: '2027-03-20 14:28:48', AnswerTime: '2027-03-20 14:29:00', EndTime: '2027-03-20 14:32:00', Duration: '180', HangupCauseCode: '4000',
  HangupSource: 'Caller', CallStatus: 'completed',
};

interface Options {
  url?: string; token?: string; nonce?: string | null; signature?: string | null; mainSignature?: string; raw?: string | Uint8Array;
  type?: string | null; headers?: Record<string, string>;
}
function request(params: Record<string, string> = HANGUP, opts: Options = {}): Request {
  const signature = opts.signature === undefined ? plivoSignatureV3(opts.token ?? TOKEN, ADDRESS, new Map(Object.entries(params)), opts.nonce ?? NONCE) : opts.signature;
  const headers = new Headers(opts.headers);
  if (opts.type !== null) headers.set('content-type', opts.type ?? 'application/x-www-form-urlencoded');
  if (opts.nonce !== null) headers.set('x-plivo-signature-v3-nonce', opts.nonce ?? NONCE);
  if (signature !== null) headers.set('x-plivo-signature-v3', signature);
  if (opts.mainSignature) headers.set('x-plivo-signature-ma-v3', opts.mainSignature);
  return new Request(opts.url ?? ADDRESS, { method: 'POST', headers, body: (opts.raw ?? new URLSearchParams(params).toString()) as BodyInit });
}

let logged: string[];
beforeEach(() => {
  Object.assign(h, { limited: false, fail: false, db: [], stored: [] });
  vi.stubEnv('PLIVO_AUTH_TOKEN', TOKEN);
  vi.stubEnv('APP_URL', ORIGIN);
  // Only the clock: three minutes after the call of HANGUP ended.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 2, 20, 14, 35) });
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/voice/hooks/plivo', () => {
  it('stores a signed end of a call once, reduced to ids, numbers, times and codes, and answers 200 with no body', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.stored).toEqual([{ source: 'webhook', calls: [{
      callUuid: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', direction: 'inbound', lineNumber: '918012345678', callerNumber: '919812345678',
      initiatedAt: new Date('2027-03-20T14:28:48Z'), answeredAt: new Date('2027-03-20T14:29:00Z'), endedAt: new Date('2027-03-20T14:32:00Z'),
      durationSeconds: 180, hangupCode: 4000, hangupSource: 'caller',
    }] }]);
    expect(h.db).toEqual(['rate:voicePlivoHook', 'store']);
  });

  it('is off (503) without the token, and touches nothing', async () => {
    vi.stubEnv('PLIVO_AUTH_TOKEN', '');
    expect((await POST(request())).status).toBe(503);
    vi.stubEnv('PLIVO_AUTH_TOKEN', '   ');
    expect((await POST(request())).status).toBe(503);
    expect(h.db).toEqual([]);
  });

  it('is off (503) on staging, also with the token', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    expect((await POST(request())).status).toBe(503);
    expect(h.db).toEqual([]);
  });

  it('is off (503) without a public address, or with one that is not HTTPS in production', async () => {
    vi.stubEnv('APP_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect((await POST(request())).status).toBe(503);
    vi.stubEnv('APP_URL', 'not a url');
    expect((await POST(request())).status).toBe(503);
    vi.stubEnv('APP_URL', 'http://app.example.test');
    vi.stubEnv('NODE_ENV', 'production');
    expect((await POST(request())).status).toBe(503);
    expect(h.db).toEqual([]);
  });

  it.each([
    ['no query', `${ORIGIN}/api/voice/hooks/plivo`], ['another version', `${ORIGIN}/api/voice/hooks/plivo?v=2`],
    ['an extra parameter', `${ORIGIN}/api/voice/hooks/plivo?v=1&x=1`], ['the query twice', `${ORIGIN}/api/voice/hooks/plivo?v=1&v=1`],
  ])('answers 400 for %s', async (_name, url) => {
    expect((await POST(request(HANGUP, { url }))).status).toBe(400);
    expect(h.db).toEqual([]);
  });

  it.each([['JSON', 'application/json'], ['multipart', 'multipart/form-data; boundary=x'], ['no content type', null]])('answers 400 for %s', async (_name, type) => {
    expect((await POST(request(HANGUP, { type }))).status).toBe(400);
    expect(h.db).toEqual([]);
  });

  it('accepts a content type with a charset', async () => {
    expect((await POST(request(HANGUP, { type: 'application/x-www-form-urlencoded; charset=UTF-8' }))).status).toBe(200);
  });

  it('answers 413 for a body over 64 KB, by its header or by its bytes', async () => {
    expect((await POST(request(HANGUP, { headers: { 'content-length': String(64 * 1024 + 1) } }))).status).toBe(413);
    expect((await POST(request(HANGUP, { raw: `Event=Hangup&Pad=${'x'.repeat(64 * 1024)}` }))).status).toBe(413);
    expect(h.db).toEqual([]);
  });

  it('answers 408 for a body that does not arrive within 5 seconds', async () => {
    vi.useFakeTimers();
    try {
      const never = new ReadableStream<Uint8Array>({ start() { /* never sends, never closes */ } });
      const slow = new Request(ADDRESS, {
        method: 'POST', body: never, duplex: 'half',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plivo-signature-v3-nonce': NONCE, 'x-plivo-signature-v3': 'x' },
      } as RequestInit);
      const pending = POST(slow);
      await vi.advanceTimersByTimeAsync(5_001);
      expect((await pending).status).toBe(408);
    } finally { vi.useRealTimers(); }
    expect(h.db).toEqual([]);
  });

  it('answers 400 for a parameter name that comes twice, even when the request is signed for one of them', async () => {
    const raw = `${new URLSearchParams(HANGUP).toString()}&To=%2B910000000000`;
    expect((await POST(request(HANGUP, { raw }))).status).toBe(400);
    expect(h.db).toEqual([]);
  });

  it('answers 400 for more than 100 names and for bytes that are not UTF-8', async () => {
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`p${n}`, '1']));
    expect((await POST(request(many))).status).toBe(400);
    expect((await POST(request(HANGUP, { raw: new Uint8Array([0x45, 0x3d, 0xff, 0xfe]) }))).status).toBe(400);
    expect(h.db).toEqual([]);
  });

  it.each([
    ['no signature', { signature: null }], ['an empty signature', { signature: '' }], ['a signature with another token', { token: 'another-token' }],
    ['no nonce', { nonce: null }], ['a signature that is not Base64', { signature: '<script>' }],
  ])('answers 401 for %s, before any database call', async (_name, opts) => {
    expect((await POST(request(HANGUP, opts as Options))).status).toBe(401);
    expect(h.db).toEqual([]);
    expect(h.stored).toEqual([]);
  });

  it('answers 401 when a signed request was changed on the way', async () => {
    const signature = plivoSignatureV3(TOKEN, ADDRESS, new Map(Object.entries(HANGUP)), NONCE);
    for (const change of [{ To: '+918099999999' }, { EndTime: '2027-03-20 15:32:00' }, { Extra: '1' }] as Record<string, string>[])
      expect((await POST(request({ ...HANGUP, ...change }, { signature }))).status).toBe(401);
    const without = Object.fromEntries(Object.entries(HANGUP).filter(([name]) => name !== 'Duration'));
    expect((await POST(request(without, { signature }))).status).toBe(401);
    expect(h.db).toEqual([]);
  });

  it('answers 401 for a signature made for the address the request names, not ours', async () => {
    // A forger who controls a host name signs for it and sends it to us with that Host: we only ever check our own constant.
    const theirs = 'https://evil.example.test/api/voice/hooks/plivo?v=1';
    const signature = plivoSignatureV3(TOKEN, theirs, new Map(Object.entries(HANGUP)), NONCE);
    expect((await POST(request(HANGUP, { url: theirs, signature, headers: { host: 'evil.example.test', 'x-forwarded-host': 'evil.example.test' } }))).status).toBe(401);
    expect(h.db).toEqual([]);
  });

  it('checks a request that arrives with a wrong Host against the fixed address', async () => {
    // Behind a proxy the request's own address is an internal one. Plivo signed our public address, and that is what counts.
    const internal = 'http://10.0.0.7:3000/api/voice/hooks/plivo?v=1';
    const response = await POST(request(HANGUP, { url: internal, headers: { host: '10.0.0.7:3000' } }));
    expect(response.status).toBe(200);
    expect(h.stored).toHaveLength(1);
  });

  it('accepts one good signature in a comma list, and the main-account header alone', async () => {
    const good = plivoSignatureV3(TOKEN, ADDRESS, new Map(Object.entries(HANGUP)), NONCE);
    const other = plivoSignatureV3('rotated-token', ADDRESS, new Map(Object.entries(HANGUP)), NONCE);
    expect((await POST(request(HANGUP, { signature: `${other},${good}` }))).status).toBe(200);
    expect((await POST(request(HANGUP, { signature: null, mainSignature: good }))).status).toBe(200);
    expect((await POST(request(HANGUP, { signature: other, mainSignature: other }))).status).toBe(401);
  });

  it('answers 429 over the limit, which only signed requests count against', async () => {
    h.limited = true;
    expect((await POST(request())).status).toBe(429);
    expect(h.db).toEqual(['rate:voicePlivoHook']);
    h.db.length = 0;
    expect((await POST(request(HANGUP, { signature: null }))).status).toBe(401);
    expect(h.db).toEqual([]);
  });

  it.each([
    ['a ringing event', { Event: 'Ring' }], ['an answer', { Event: 'StartApp' }], ['an end without a start time', { StartTime: '' }],
    ['an end without an end time', { EndTime: '' }], ['an end without a call id', { CallUUID: '' }], ['a call id that is no id', { CallUUID: "x' OR 1=1 --" }],
  ])('acknowledges and ignores %s', async (_name, change) => {
    const response = await POST(request({ ...HANGUP, ...change }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ignored' });
    expect(h.stored).toEqual([]);
    expect(h.db).not.toContain('store');
  });

  it('ignores a signed request sent again after its receipt was deleted: it would come back as a call we missed', async () => {
    const ended = Date.UTC(2027, 2, 20, 14, 32), days30 = 30 * 24 * 3_600_000;
    vi.setSystemTime(ended + days30);
    await POST(request());
    expect(h.stored).toHaveLength(1);
    vi.setSystemTime(ended + days30 + 1000);
    const response = await POST(request());
    expect([response.status, await response.json()]).toEqual([200, { status: 'ignored' }]);
    expect(h.stored).toHaveLength(1);
  });

  it('answers 500 when the receipt cannot be stored, so nothing is acknowledged', async () => {
    h.fail = true;
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(h.stored).toEqual([]);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('stores the same request again through the same key: a replay is the store\'s to drop, and the route says 200', async () => {
    const [first, again] = [request(), request()];
    expect((await POST(first)).status).toBe(200);
    expect((await POST(again)).status).toBe(200);
    expect(h.stored.map((s) => s.calls[0].callUuid)).toEqual(['90b6eb07-796c-4d86-a4fd-44ed11667ddb', '90b6eb07-796c-4d86-a4fd-44ed11667ddb']);
  });

  it('logs no number, call id, token, nonce or signature, on any path', async () => {
    await POST(request());
    h.fail = true;
    await POST(request());
    h.fail = false;
    await POST(request(HANGUP, { token: 'another-token' }));
    await POST(request({ ...HANGUP, Event: 'Ring' }));
    await POST(request(HANGUP, { url: `${ORIGIN}/api/voice/hooks/plivo` }));
    const all = logged.join('\n');
    for (const secret of [TOKEN, NONCE, '9812345678', '8012345678', '90b6eb07', plivoSignatureV3(TOKEN, ADDRESS, new Map(Object.entries(HANGUP)), NONCE)])
      expect(all).not.toContain(secret);
    expect(logged).toEqual(['[voice plivo hook] delivery could not be recorded']);
  });

  it('gives no detail of the failure to the sender', async () => {
    h.fail = true;
    expect(await (await POST(request())).text()).toBe('Unavailable');
    expect(await (await POST(request(HANGUP, { signature: null }))).text()).toBe('Invalid signature');
  });
});
