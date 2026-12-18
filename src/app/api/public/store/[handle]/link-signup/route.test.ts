import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v2.4-e1: the public sign-up route with the database mocked out. The lib runs for real, so the switch, the honeypot and the
// parser are checked in their order; the shop lookup, the limits and the tenant work are fakes.
const h = vi.hoisted(() => ({
  burst: vi.fn(), resolve: vi.fn(), limit: vi.fn(), tenant: vi.fn(), plus: vi.fn(), query: vi.fn(), execute: vi.fn(),
}));
vi.mock('@/lib/rate-limit', async (orig) => ({ ...(await orig<object>()), checkRateLimit: h.burst }));
vi.mock('@/lib/commerce/public-shop', async (orig) => ({
  ...(await orig<object>()), resolvePublicShop: h.resolve, enforceShopLimit: h.limit, inShopTenant: h.tenant,
}));
vi.mock('@/lib/commerce/link-page', () => ({ linkPagePlusTx: h.plus }));

import { AuthError } from '@/lib/auth/errors';
import { POST } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const body = { email: ' Asha@Example.COM ', name: 'Asha', consent: true };
const ok = { success: true, limit: 10, remaining: 9, reset: Date.now() + 60_000 };
const send = (b: unknown = body, headers: Record<string, string> = { origin: 'https://app.test' }, handle = 'veda-herbs') =>
  POST(new Request(`https://app.test/api/public/store/${handle}/link-signup`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof b === 'string' ? b : JSON.stringify(b),
  }), { params: Promise.resolve({ handle }) });
const dbTouched = () => [h.resolve, h.limit, h.tenant, h.execute].some((fn) => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.test');
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  for (const fn of Object.values(h)) fn.mockReset();
  h.burst.mockResolvedValue(ok);
  h.resolve.mockResolvedValue(ACCOUNT);
  h.limit.mockResolvedValue(undefined);
  h.plus.mockResolvedValue(true);
  h.query.mockResolvedValue([{ enabled: true, signup_enabled: true, signup_ask_phone: false }]);
  h.execute.mockResolvedValue(1);
  h.tenant.mockImplementation((_a: string, work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: h.query, $executeRaw: h.execute }));
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/store/[handle]/link-signup (v2.4-e1)', () => {
  it('answers 404 before any database call while the switch is off', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    const res = await send();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'not_found' });
    expect(dbTouched()).toBe(false);
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'TRUE');
    expect((await send()).status).toBe(404);
    expect(dbTouched()).toBe(false);
  });

  it('refuses a foreign or missing Origin, a bad handle and a body that is not a small JSON object', async () => {
    expect((await send(body, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await send(body, {})).status).toBe(403);
    expect((await send(body, undefined, 'Bad Handle!')).status).toBe(404);
    expect((await send('not json')).status).toBe(400);
    expect((await send('[1]')).status).toBe(400);
    expect((await send({ email: 'a@b.co', consent: true, name: 'x'.repeat(9000) })).status).toBe(400);
    expect(dbTouched()).toBe(false);
  });

  it('gives a filled honeypot the normal answer and writes nothing', async () => {
    const res = await send({ ...body, website: 'http://spam.test' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(dbTouched()).toBe(false);
  });

  it('answers code-only 400s for a bad email, a bad phone and a missing consent', async () => {
    expect(await (await send({ ...body, email: 'nope' })).json()).toEqual({ code: 'invalid', field: 'email' });
    expect(await (await send({ ...body, phone: '12' })).json()).toEqual({ code: 'invalid', field: 'phone' });
    for (const consent of [undefined, 'true', 1, false]) {
      const res = await send({ ...body, consent });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: 'consent_required' });
    }
    expect(dbTouched()).toBe(false);
  });

  it('maps a durable limit refusal to 429 without writing', async () => {
    h.limit.mockRejectedValueOnce(new AuthError('Too many requests', 429));
    const res = await send();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: 'too_many' });
    expect(h.tenant).not.toHaveBeenCalled();
    h.burst.mockResolvedValueOnce({ ...ok, success: false });
    expect((await send()).status).toBe(429);
  });

  it('saves the lowercased address only to the sign-up table and answers the same for a known address', async () => {
    const res = await send({ ...body, phone: '+919876543210' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.limit.mock.calls).toEqual([['linkSignupIp', expect.any(String)], ['linkSignupShop', ACCOUNT]]);
    expect(h.execute).toHaveBeenCalledTimes(1);
    const [strings, ...values] = h.execute.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join('?')).toMatch(/^INSERT INTO link_page_signups/);
    expect(strings.join('?')).toContain('ON CONFLICT (account_id, email) DO NOTHING');
    // The page does not ask for a phone, so the typed one is dropped.
    expect(values).toEqual([ACCOUNT, 'asha@example.com', 'Asha', null]);
    h.execute.mockResolvedValueOnce(0);
    expect(await (await send()).json()).toEqual({ ok: true });
  });

  it('answers 404 when the page, its block or the plan key is off, and for an unknown shop', async () => {
    h.query.mockResolvedValueOnce([{ enabled: true, signup_enabled: false, signup_ask_phone: false }]);
    expect((await send()).status).toBe(404);
    h.query.mockResolvedValueOnce([{ enabled: false, signup_enabled: true, signup_ask_phone: false }]);
    expect((await send()).status).toBe(404);
    h.plus.mockResolvedValueOnce(false);
    expect((await send()).status).toBe(404);
    h.resolve.mockResolvedValueOnce(null);
    expect((await send()).status).toBe(404);
    expect(h.execute).not.toHaveBeenCalled();
  });
});
