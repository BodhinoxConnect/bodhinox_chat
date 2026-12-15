import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, expectNoLeak, KEY, mocks, params, post, resetMocks, TOKEN } from '../../_lib/route-mocks';

const h = vi.hoisted(() => ({ submit: vi.fn(), ip: vi.fn() }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/prechat-submit', () => ({ submitDetails: h.submit }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitDetailsIp: h.ip, limitDetailsVisitor: vi.fn() }));

import { WebchatPublicError, WebchatRateLimited } from '@/lib/webchat/ingest';
import { POST } from './route';

const auth = { authorization: `Bearer ${TOKEN}` };
const body = { name: 'Asha', consent: true, consent_version: 'v1' };
const send = (b: unknown = body, headers: Record<string, string> = auth) => POST(post(`${KEY}/details`, b, headers), params());
const limited = { success: false, limit: 1, remaining: 0, reset: Date.now() + 60_000 };

beforeEach(() => {
  resetMocks();
  h.submit.mockReset().mockResolvedValue(undefined);
  h.ip.mockReset().mockResolvedValue(null);
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.test');
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/webchat/[key]/details', () => {
  it('answers 404 before anything while the switch is off, and for a bad key', async () => {
    expect((await POST(post('wk_x/details', body, auth), params('wk_x'))).status).toBe(404);
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await send()).status).toBe(404);
    expect(calledAny()).toBe(false);
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('refuses a foreign or missing Origin, a large body, no object and no token', async () => {
    expect((await send(body, { ...auth, origin: 'https://evil.test' })).status).toBe(403);
    const bare = new Request(`https://app.test/api/public/webchat/${KEY}/details`, { method: 'POST', body: JSON.stringify(body), headers: auth });
    expect((await POST(bare, params())).status).toBe(403);
    expect((await send({ name: 'x'.repeat(17_000) })).status).toBe(413);
    expect((await send('"x"')).status).toBe(400);
    expect((await send(body, {})).status).toBe(401);
    mocks.widgetGate.mockResolvedValueOnce(null);
    expect((await send()).status).toBe(404);
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('answers a filled honeypot with 200 and stores nothing', async () => {
    const response = await send({ ...body, website: 'https://spam.test' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('stores the details and answers only ok', async () => {
    const response = await send();
    expect(response.status).toBe(200);
    expect(await expectNoLeak(response)).toBe('{"ok":true}');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(h.submit).toHaveBeenCalledWith(expect.objectContaining({ body, tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) }));
  });

  it('maps limits, refusals and a phone race to fixed codes', async () => {
    h.ip.mockResolvedValueOnce(limited);
    const tooMany = await send();
    expect(tooMany.status).toBe(429);
    expect(Number(tooMany.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(h.submit).not.toHaveBeenCalled();
    const after = async (error: unknown) => { h.submit.mockRejectedValueOnce(error); const r = await send(); return [r.status, (await r.json()).code]; };
    expect(await after(new WebchatRateLimited(limited))).toEqual([429, 'too_many']);
    expect(await after(new WebchatPublicError('consent_required'))).toEqual([400, 'consent_required']);
    expect(await after(new WebchatPublicError('details_required'))).toEqual([403, 'details_required']);
    expect(await after(new WebchatPublicError('unauthorized'))).toEqual([401, 'unauthorized']);
    expect(await after({ code: '23505' })).toEqual([503, 'busy']);
  });
});
