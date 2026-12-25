import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({ executeRaw: vi.fn(), resolveToken: vi.fn(), checkRateLimit: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $executeRaw: mocks.executeRaw }) }));
vi.mock('./call-tokens', () => ({ resolveToken: mocks.resolveToken, VOICE_TOKEN_PATTERN: /^bvt_[A-Za-z0-9_-]{43}$/ }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...await original<object>(), checkRateLimit: mocks.checkRateLimit }));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { signVoiceRequest, voicePath } from './internal-auth';
import { __resetVoiceGateForTests, handleVoiceRequest, leaveVoiceGate, outsideVoiceGate, VOICE_ERROR_CODES, VoiceRefusal } from './internal-http';
import type { VoiceRoute } from './limits';

const SECRET = 'test-voice-secret-000000000000000000000000000000';
const TOKEN = `bvt_${'A'.repeat(43)}`;
const REF = { accountId: '11111111-1111-4111-8111-111111111111', tokenId: '22222222-2222-4222-8222-222222222222', hash: 'x' };
const PHONE = '+919812345678', SPEECH = 'my card number is four one', CLAIM = `bvc_${'C'.repeat(43)}`, NONCE = 'q-7_Zk3vT0aBcDeFgHiJkL';
const schema = z.strictObject({ value: z.string().max(200) });
const GOOD = JSON.stringify({ value: 'x' });

/** The receipt insert, not the clean-up that may follow it. */
const receipts = () => mocks.executeRaw.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO voice_internal_receipts'));
const lines: unknown[][] = [];

interface Send {
  route?: VoiceRoute; body?: string; token?: string | null; signedToken?: string | null; t?: number; secret?: string; query?: string;
  headers?: Record<string, string>; signature?: string | null; stream?: ReadableStream;
}
function send({ route = 'turns', body = GOOD, token = TOKEN, signedToken = token, t = Math.floor(Date.now() / 1000), secret = SECRET, query = '',
  headers = {}, signature, stream }: Send = {}): Request {
  const signed = signature === undefined ? signVoiceRequest({ secret, t, nonce: NONCE, path: voicePath(route), body, token: signedToken }) : signature;
  return new Request(`https://app.test${voicePath(route)}${query}`, {
    method: 'POST', body: stream ?? body, ...(stream ? { duplex: 'half' } : {}),
    headers: { 'content-type': 'application/json', ...(signed === null ? {} : { 'x-bodhinox-voice-signature': signed }),
      ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
  } as RequestInit);
}
const work = vi.fn();
const turns = (request: Request) => handleVoiceRequest({ request, route: 'turns', schema, token: 'turns', work });
const claim = (request: Request) => handleVoiceRequest({ request, route: 'claim', schema, token: 'none', work });

/** Status and code, after checking the shape every refusal must have. */
async function refusal(response: Response): Promise<[number, string]> {
  const body = await response.json() as Record<string, string>;
  expect(Object.keys(body)).toEqual(['error']);
  expect(VOICE_ERROR_CODES).toContain(body.error);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return [response.status, body.error];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('VOICE_INTERNAL_SECRET', SECRET);
  vi.stubEnv('VOICE_INTERNAL_SECRET_NEXT', '');
  __resetRateLimitForTests();
  __resetVoiceGateForTests();
  mocks.executeRaw.mockResolvedValue(1);
  mocks.resolveToken.mockResolvedValue(REF);
  mocks.checkRateLimit.mockResolvedValue({ success: true, remaining: 1, reset: Date.now() + 60_000, limit: 1 });
  work.mockResolvedValue({ stored: 1 });
  lines.length = 0;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('handleVoiceRequest: an accepted request', () => {
  it('gives work the checked body and the token row, and returns its reply', async () => {
    const response = await turns(send());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ stored: 1 });
    expect(work).toHaveBeenCalledExactlyOnceWith({ input: { value: 'x' }, token: REF, receivedAt: expect.any(Number) });
    expect(mocks.resolveToken).toHaveBeenCalledWith(createHash('sha256').update(TOKEN).digest('hex'));
    expect(receipts()[0].slice(1)).toEqual([NONCE, expect.stringMatching(/^v[0-9a-f]{12}$/), 'turns']);
    expect(mocks.checkRateLimit).toHaveBeenCalledExactlyOnceWith(`voice:turns:${REF.tokenId}`, { limit: 60, windowMs: 60_000 });
  });

  it('claim: no token, and the platform limit', async () => {
    expect((await claim(send({ route: 'claim', token: null }))).status).toBe(200);
    expect(work).toHaveBeenCalledWith(expect.objectContaining({ token: null }));
    expect(mocks.resolveToken).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).toHaveBeenCalledExactlyOnceWith('voice:claim', { limit: 60, windowMs: 60_000 });
  });

  it('inbound: the platform limit is left to grantInbound, which counts the line first', async () => {
    const response = await handleVoiceRequest({ request: send({ route: 'inbound', token: null }), route: 'inbound', schema, token: 'none', work });
    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('accepts the next secret during a rotation', async () => {
    vi.stubEnv('VOICE_INTERNAL_SECRET', 'another-secret-11111111111111111111111');
    vi.stubEnv('VOICE_INTERNAL_SECRET_NEXT', SECRET);
    expect((await turns(send())).status).toBe(200);
  });
});

describe('handleVoiceRequest: order of checks', () => {
  it('503 not_configured before the body is read', async () => {
    vi.stubEnv('VOICE_INTERNAL_SECRET', 'too-short');
    const request = send();
    expect(await refusal(await turns(request))).toEqual([503, 'not_configured']);
    expect(request.bodyUsed).toBe(false);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('429 per IP before the body is read, with Retry-After, and other addresses go on', async () => {
    const from = (ip: string) => send({ signature: 'x', headers: { 'x-forwarded-for': ip } });
    for (let i = 0; i < 1_200; i += 1) await turns(from('203.0.113.7'));
    const request = from('203.0.113.7');
    const response = await turns(request);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refusal(response)).toEqual([429, 'rate_limited']);
    expect(request.bodyUsed).toBe(false);
    expect(await refusal(await turns(from('203.0.113.8')))).toEqual([401, 'bad_signature']);
  });

  it('strangers cannot use up the share of the voice service, whose requests may come from the same address', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.7' };
    for (let i = 0; i < 1_201; i += 1) await turns(send({ signature: null, headers }));
    expect(await refusal(await turns(send({ secret: 'unknown-secret-000000000000000000000000', headers })))).toEqual([429, 'rate_limited']);
    expect((await turns(send({ headers }))).status).toBe(200);
  });

  it('requests that name our key have a limit of their own', async () => {
    for (let i = 0; i < 1_200; i += 1) await turns(send({ signedToken: null, headers: { 'x-forwarded-for': `203.0.113.${i % 200}` } }));
    expect(await refusal(await turns(send()))).toEqual([429, 'rate_limited']);
  });

  it.each<[string, Send]>([['no signature', { signature: null }], ['a malformed one', { signature: 't=1' }], ['an unknown key', { secret: 'unknown-secret-000000000000000000000000' }]])(
    'a stranger with %s is refused before the body is read', async (_name, options) => {
      const request = send({ body: 'x'.repeat(128 * 1024 + 1), ...options });
      expect(await refusal(await turns(request))).toEqual([401, 'bad_signature']);
      expect(request.bodyUsed).toBe(false);
    });

  it('413 for an oversize body, also without a content length', async () => {
    const big = 'x'.repeat(128 * 1024 + 1);
    expect(await refusal(await turns(send({ body: big })))).toEqual([413, 'too_large']);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    expect(await refusal(await turns(send({ stream })))).toEqual([413, 'too_large']);
  });

  it('408 for a body that takes longer than 5 s', async () => {
    vi.useFakeTimers();
    const pending = turns(send({ stream: new ReadableStream({}) }));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await refusal(await pending)).toEqual([408, 'body_timeout']);
  });

  it.each<[string, Send, string]>([
    ['no signature', { signature: null }, 'bad_signature'],
    ['wrong secret', { secret: 'wrong-secret-0000000000000000000000000000' }, 'bad_signature'],
    ['another token than the signed one', { signedToken: `bvt_${'B'.repeat(43)}` }, 'bad_signature'],
    ['a token that was not signed', { signedToken: null }, 'bad_signature'],
    ['an old time', { t: Math.floor(Date.now() / 1000) - 300 }, 'stale'],
  ])('401 for %s, before any database work', async (_name, options, code) => {
    expect(await refusal(await turns(send(options)))).toEqual([401, code]);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
    expect(mocks.resolveToken).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it('a request signed for finish is refused by turns', async () => {
    const signature = signVoiceRequest({ secret: SECRET, t: Math.floor(Date.now() / 1000), nonce: NONCE, path: voicePath('finish'), body: GOOD, token: TOKEN });
    expect(await refusal(await turns(send({ signature })))).toEqual([401, 'bad_signature']);
  });

  it('401 replayed when the one-time number was used, and nothing after it runs', async () => {
    mocks.executeRaw.mockResolvedValue(0);
    expect(await refusal(await turns(send()))).toEqual([401, 'replayed']);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.resolveToken).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it('503 unavailable when the one-time number cannot be stored: no replay check, no work', async () => {
    mocks.executeRaw.mockRejectedValue(new Error('connection refused'));
    expect(await refusal(await turns(send()))).toEqual([503, 'unavailable']);
    expect(work).not.toHaveBeenCalled();
  });

  it('429 for the platform limit before the body check, with Retry-After', async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, remaining: 0, reset: Date.now() + 30_000, limit: 60 });
    const response = await claim(send({ route: 'claim', token: null, body: 'not json' }));
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(25);
    expect(await refusal(response)).toEqual([429, 'rate_limited']);
  });

  it('429 for the token limit, after the token was found and before the work', async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, remaining: 0, reset: Date.now() - 5, limit: 60 });
    const response = await turns(send());
    expect(response.headers.get('retry-after')).toBe('1');
    expect(await refusal(response)).toEqual([429, 'rate_limited']);
    expect(work).not.toHaveBeenCalled();
  });

  it.each<[string, Send]>([
    ['a query string', { query: '?a=1' }],
    ['a body that is not JSON', { body: '{' }],
    ['an empty body', { body: '' }],
    ['an account in the body', { body: JSON.stringify({ value: 'x', account_id: REF.accountId }) }],
    ['a call in the body', { body: JSON.stringify({ value: 'x', call_id: REF.tokenId }) }],
  ])('422 for %s, before the token is looked up', async (_name, options) => {
    expect(await refusal(await turns(send(options)))).toEqual([422, 'invalid']);
    expect(mocks.resolveToken).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it('422 when claim carries an Authorization header', async () => {
    expect(await refusal(await claim(send({ route: 'claim' })))).toEqual([422, 'invalid']);
    expect(work).not.toHaveBeenCalled();
  });

  it.each([['missing', null], ['malformed', 'bvt_short'], ['a claim code', CLAIM]])('401 token_invalid for a token that is %s, without a look-up', async (_name, token) => {
    expect(await refusal(await turns(send({ token })))).toEqual([401, 'token_invalid']);
    expect(mocks.resolveToken).not.toHaveBeenCalled();
  });

  it('401 token_invalid for an unknown token', async () => {
    mocks.resolveToken.mockResolvedValue(null);
    expect(await refusal(await turns(send()))).toEqual([401, 'token_invalid']);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('handleVoiceRequest: the work', () => {
  it('passes a refusal on', async () => {
    work.mockRejectedValue(new VoiceRefusal(409, 'call_limit'));
    expect(await refusal(await turns(send()))).toEqual([409, 'call_limit']);
  });

  it('an unexpected error is 500 internal, and the log holds only its name', async () => {
    work.mockRejectedValue(new TypeError(`${PHONE} ${SPEECH}`));
    expect(await refusal(await turns(send()))).toEqual([500, 'internal']);
    expect(lines).toEqual([['[voice]', { route: 'turns', code: 'internal', kid: expect.any(String), ms: expect.any(Number), account: expect.stringMatching(/^[0-9a-f]{8}$/), error: 'TypeError' }]]);
  });

  it('runs four at a time; a fifth waits 2 s, then gets 503 busy, and a freed place is used again', async () => {
    vi.useFakeTimers();
    const release: (() => void)[] = [];
    work.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve({ stored: 1 })); }));
    const running = Array.from({ length: 4 }, () => turns(send()));
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(4));
    const fifth = turns(send());
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await refusal(await fifth)).toEqual([503, 'busy']);
    expect(work).toHaveBeenCalledTimes(4);

    const sixth = turns(send());
    await vi.advanceTimersByTimeAsync(100);
    release[0]();
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(5));
    release.forEach((done) => done());
    for (const response of await Promise.all([...running, sixth])) expect(response.status).toBe(200);
    // Every place is free again.
    work.mockResolvedValue({ stored: 1 });
    for (const response of await Promise.all(Array.from({ length: 4 }, () => turns(send())))) expect(response.status).toBe(200);
  });

  describe('a wait for a provider or storage', () => {
    /** Four requests that all wait outside the gate, until finish() is called. */
    const waiters = async (wait: (work: () => Promise<unknown>) => Promise<unknown>) => {
      const release: (() => void)[] = [];
      work.mockImplementation(async () => { await wait(() => new Promise<void>((resolve) => { release.push(resolve); })); return { waited: true }; });
      const running = Array.from({ length: 4 }, () => turns(send()));
      await vi.waitFor(() => expect(release).toHaveLength(4));
      return { running, finish: () => release.forEach((done) => done()) };
    };
    /** Four requests that hold every place. */
    const holders = async () => {
      const release: (() => void)[] = [];
      work.mockClear();
      work.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve({ held: true })); }));
      const running = Array.from({ length: 4 }, () => turns(send()));
      await vi.waitFor(() => expect(release).toHaveLength(4));
      return { running, finish: () => release.forEach((done) => done()) };
    };
    const statuses = async (responses: Promise<Response>[]) => (await Promise.all(responses)).map((response) => response.status);

    it('holds no place, and takes one again after it: never more than four work at once', async () => {
      const outside = await waiters(outsideVoiceGate);
      const inside = await holders();
      const resumed = vi.fn();
      outside.running.forEach((response) => void response.then(resumed));
      outside.finish();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(resumed).not.toHaveBeenCalled();
      inside.finish();
      expect(await statuses([...inside.running, ...outside.running])).toEqual(Array(8).fill(200));
      // Every place came back exactly once.
      const again = await holders();
      vi.useFakeTimers();
      const fifth = turns(send());
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await fifth).status).toBe(503);
      vi.useRealTimers();
      again.finish();
      expect(await statuses(again.running)).toEqual(Array(4).fill(200));
    });

    it('is 503 busy when no place is free again within 2 s, and gives no place back twice', async () => {
      const outside = await waiters(outsideVoiceGate);
      const inside = await holders();
      vi.useFakeTimers();
      outside.finish();
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await statuses(outside.running)).toEqual(Array(4).fill(503));
      const fifth = turns(send());
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await fifth).status).toBe(503);
      vi.useRealTimers();
      inside.finish();
      expect(await statuses(inside.running)).toEqual(Array(4).fill(200));
    });

    it('a request that left the gate for good replies while every place is taken', async () => {
      const outside = await waiters(async (wait) => { leaveVoiceGate(); leaveVoiceGate(); await wait(); });
      const inside = await holders();
      outside.finish();
      expect(await statuses(outside.running)).toEqual(Array(4).fill(200));
      inside.finish();
      expect(await statuses(inside.running)).toEqual(Array(4).fill(200));
    });

    it('passes the error of the wait on, and only runs the work outside a voice request', async () => {
      work.mockImplementation(() => outsideVoiceGate(async () => { throw new VoiceRefusal(409, 'call_limit'); }));
      for (let i = 0; i < 5; i += 1) expect(await refusal(await turns(send()))).toEqual([409, 'call_limit']);
      expect(await outsideVoiceGate(async () => 7)).toBe(7);
    });
  });

  it('a failed clean-up of old receipts never fails a finish', async () => {
    mocks.executeRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('timeout'));
    const response = await handleVoiceRequest({ request: send({ route: 'finish' }), route: 'finish', schema, token: 'finish', work });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(mocks.executeRaw).toHaveBeenCalledTimes(2));
    const prune = String(mocks.executeRaw.mock.calls[1][0]);
    expect(prune).toContain("interval '10 minutes'");
    // The worker may not UPDATE receipts, and PostgreSQL asks for that right for a row lock.
    expect(prune).not.toContain('FOR UPDATE');
  });
});

it('never logs a phone number, speech, a token, a claim, a one-time number or a body', async () => {
  const secretBody = JSON.stringify({ value: `${PHONE} ${SPEECH} ${CLAIM}` });
  const failure = new Error(`${PHONE} ${SPEECH} ${TOKEN} ${CLAIM} ${NONCE}`);
  const setups: [string, Send, () => void][] = [
    ['200', {}, () => {}],
    ['401', { signature: null }, () => {}],
    ['401', { t: 1 }, () => {}],
    ['401', {}, () => mocks.executeRaw.mockResolvedValueOnce(0)],
    ['503', {}, () => mocks.executeRaw.mockRejectedValueOnce(failure)],
    ['422', { body: JSON.stringify({ value: SPEECH, phone: PHONE }) }, () => {}],
    ['422', { query: `?phone=${PHONE}` }, () => {}],
    ['401', { token: CLAIM }, () => {}],
    ['500', {}, () => mocks.resolveToken.mockRejectedValueOnce(failure)],
    ['429', {}, () => mocks.checkRateLimit.mockResolvedValueOnce({ success: false, remaining: 0, reset: Date.now(), limit: 1 })],
    ['409', {}, () => work.mockRejectedValueOnce(new VoiceRefusal(409, 'call_limit'))],
    ['500', {}, () => work.mockRejectedValueOnce(failure)],
    ['413', { body: PHONE.repeat(20_000) }, () => {}],
  ];
  for (const [status, options, prepare] of setups) {
    prepare();
    expect(String((await turns(send({ body: secretBody, ...options }))).status)).toBe(status);
  }
  expect(lines.length).toBeGreaterThanOrEqual(setups.length);
  const logged = JSON.stringify(lines, (_key, value: unknown) => value instanceof Error ? `${value.name} ${value.message} ${value.stack}` : value);
  for (const secret of [PHONE, PHONE.slice(1), SPEECH, TOKEN, CLAIM, NONCE, SECRET, REF.accountId, REF.tokenId]) expect(logged).not.toContain(secret);
});
