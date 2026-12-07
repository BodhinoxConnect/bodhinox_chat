// Support link pieces that need no database: the SOP stats answer is checked field by field and cached
// 60 s (also when unreachable), the stats call is signed with chat's outbound secret, the hand-off
// context keeps a path, viewport and browser family only, change cursors are strict, inbound envelopes
// are validated before anything is read, and the HTTP guard answers 503 / 413 / 401 / 422.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { kidOf, MAX_LINK_BODY, signatureHeader, SIGNATURE_HEADER, verifySignature } from './sign';
import { fetchSopStats, parseSopStats, resetStatsCache, STATS_CACHE_MS } from './stats';
import { parseUserAgent, pathOnly, viewportOf } from './outbox';
import { decodeCursor } from './changes';
import { parseEnvelope } from './receive';
import { verifiedBody } from './http';

const SECRET_IN = 'chat-in-secret-'.padEnd(48, 'a');
const SECRET_OUT = 'chat-out-secret-'.padEnd(48, 'b');
const ENV = { SUPPORT_LINK_SECRET_IN: SECRET_IN, SUPPORT_LINK_SECRET_OUT: SECRET_OUT, SUPPORT_LINK_URL: 'https://support.example.test' };
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';
const STATS = { new_unassigned: 2, open: 5, pending: 1, on_hold: 0, breaching: 1, solved_today: 3, median_first_response_7d_min: 12.5,
  csat_pct_30d: null, workspaces: [{ account_id: ACCOUNT.toUpperCase(), open: 5, breaching: 1 }, { account_id: 'x', open: 1, breaching: 0 }],
  generated_at: '2026-12-07T10:00:00Z' };

afterEach(() => {
  vi.unstubAllGlobals();
  resetStatsCache();
});

describe('SOP stats', () => {
  it('accepts the contract shape and drops malformed workspaces', () => {
    expect(parseSopStats(STATS)).toEqual({ ...STATS, workspaces: [{ account_id: ACCOUNT, open: 5, breaching: 1 }],
      generated_at: '2026-12-07T10:00:00.000Z' });
  });

  it('refuses a missing, negative, fractional or wrongly typed headline count', () => {
    for (const bad of [null, [], 'x', { ...STATS, open: -1 }, { ...STATS, pending: 1.5 }, { ...STATS, breaching: '1' },
      { ...STATS, solved_today: undefined }, { ...STATS, csat_pct_30d: 'high' }, { ...STATS, median_first_response_7d_min: -2 }])
      expect(parseSopStats(bad)).toBeNull();
  });

  it('signs the call with the outbound secret and caches the answer, also a failure, for 60 s', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const header = new Headers(init.headers).get(SIGNATURE_HEADER);
      const verified = verifySignature(header, String(init.body), new Map([[kidOf(SECRET_OUT), SECRET_OUT]]), Math.floor(Date.now() / 1000));
      expect(verified.ok).toBe(true);
      return new Response(JSON.stringify(STATS), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const now = Date.now();
    expect((await fetchSopStats(ENV, now))?.open).toBe(5);
    expect(fetchMock.mock.calls[0][0]).toBe('https://support.example.test/link/v1/stats');
    await fetchSopStats(ENV, now + STATS_CACHE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resetStatsCache();
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await fetchSopStats(ENV, now)).toBeNull();
    expect(await fetchSopStats(ENV, now + 1000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await fetchSopStats(ENV, now + STATS_CACHE_MS))?.open).toBe(5);
  });

  it('never calls out while the link is off', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchSopStats({ ...ENV, SUPPORT_LINK_ENABLED: 'false' })).toBeNull();
    resetStatsCache();
    expect(await fetchSopStats({})).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('hand-off context', () => {
  it('keeps the path without query or fragment, a WxH viewport and the browser family only', () => {
    expect(pathOnly('/inbox?token=abc#x')).toBe('/inbox');
    expect(pathOnly('https://evil.test/')).toBeNull();
    expect(pathOnly(`/${'a'.repeat(300)}`)).toBeNull();
    expect(viewportOf('1280x800')).toBe('1280x800');
    expect(viewportOf('1280x800; drop')).toBeNull();
    expect(parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'))
      .toEqual({ browser: 'Chrome 131', os: 'Windows' });
    expect(parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'))
      .toEqual({ browser: 'Edge 131', os: 'Windows' });
    expect(parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'))
      .toEqual({ browser: 'Safari 18', os: 'iOS' });
    expect(parseUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toEqual({ browser: 'Firefox 133', os: 'Linux' });
    expect(parseUserAgent(null)).toEqual({ browser: null, os: null });
  });
});

describe('changes cursor', () => {
  it('reads "<timestamp>|<uuid>" and refuses anything else', () => {
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor(`2026-12-07T10:00:00.123456Z|${CONV.toUpperCase()}`)).toEqual({ at: '2026-12-07T10:00:00.123456Z', id: CONV });
    for (const bad of [5, 'x', `2026-12-07|${CONV}`, `2026-12-07T10:00:00Z|nope`, `2026-12-07T10:00:00Z|${CONV}|x`, 'a'.repeat(201)])
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ status: 422, code: 'invalid' }));
  });
});

describe('inbound envelope', () => {
  const ok = { event_id: '33333333-3333-4333-8333-333333333333', kind: 'ticket.queued', occurred_at: '2026-12-07T10:00:00Z',
    account_id: ACCOUNT, conversation_id: CONV, seq: 1, data: { ticket_key: 'KS-1001' } };
  it('accepts a known kind and refuses unknown kinds, missing ids and bad shapes', () => {
    expect(parseEnvelope(ok).kind).toBe('ticket.queued');
    expect(parseEnvelope({ ...ok, kind: 'ping', account_id: null, conversation_id: null }).kind).toBe('ping');
    for (const bad of [null, [], { ...ok, kind: 'ticket.created' }, { ...ok, event_id: 'x' }, { ...ok, account_id: null },
      { ...ok, conversation_id: 'x' }, { ...ok, data: 'x' }])
      expect(() => parseEnvelope(bad)).toThrow(expect.objectContaining({ status: 422 }));
  });
});

describe('inbound HTTP guard', () => {
  const nowS = 1_800_000_000;
  const now = () => nowS * 1000;
  const post = (body: string, header: string | null) => new Request('https://app.test/api/support-link/v1/events', {
    method: 'POST', body, headers: header ? { [SIGNATURE_HEADER]: header, 'content-type': 'application/json' } : {} });
  const status = (request: Request, env: Record<string, string>) => verifiedBody(request, env, now)
    .then(() => [200, null], (e: { status: number; code: string }) => [e.status, e.code]);
  const body = JSON.stringify({ hello: 'world' });

  it('answers 503 link_disabled with no secret or with the kill switch', async () => {
    expect(await status(post(body, null), {})).toEqual([503, 'link_disabled']);
    expect(await status(post(body, signatureHeader(body, SECRET_IN, nowS)), { ...ENV, SUPPORT_LINK_ENABLED: 'off' })).toEqual([503, 'link_disabled']);
  });

  it('refuses an oversize body, a bad, stale or unknown-kid signature, and non-JSON', async () => {
    const big = 'x'.repeat(MAX_LINK_BODY + 1);
    expect(await status(post(big, signatureHeader(big, SECRET_IN, nowS)), ENV)).toEqual([413, 'too_large']);
    expect(await status(post(body, null), ENV)).toEqual([401, 'bad_signature']);
    expect(await status(post(body, signatureHeader(body, SECRET_OUT, nowS)), ENV)).toEqual([401, 'bad_signature']);
    expect(await status(post(body, signatureHeader(body, SECRET_IN, nowS - 301)), ENV)).toEqual([401, 'stale']);
    expect(await status(post('not json', signatureHeader('not json', SECRET_IN, nowS)), ENV)).toEqual([422, 'invalid']);
    const result = await verifiedBody(post(body, signatureHeader(body, SECRET_IN, nowS)), ENV, now);
    expect(result.value).toEqual({ hello: 'world' });
  });

  it('accepts the next secret during a rotation', async () => {
    const next = 'next-secret-'.padEnd(48, 'c');
    expect(await status(post(body, signatureHeader(body, next, nowS)), { ...ENV, SUPPORT_LINK_SECRET_IN_NEXT: next })).toEqual([200, null]);
  });
});
