// The public cart route with the real signature and parsing; only the database is replaced.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveWooStore: vi.fn(), withTenant: vi.fn(), limitOk: true, keys: [] as string[] }));
vi.mock('@/lib/integrations/woocommerce/stores', () => ({ resolveWooStore: h.resolveWooStore, wooStoreExists: vi.fn(async () => true) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string) => { h.keys.push(key); return { success: h.limitOk }; },
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));

import { POST } from './route';

const STORE = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'b'.repeat(32);
const now = () => Math.floor(Date.now() / 1000);
const cart = (over: Record<string, unknown> = {}) => ({
  v: 1, type: 'cart', sent_at: now(), cart_token: TOKEN, phone: '+919876543210', country: 'IN', first_name: 'R', last_name: '', marketing_consent: true,
  currency: 'INR', total: '10.00', item_count: 1, first_item: 'Shirt', recovery_url: `https://shop.example.com/?bodhinox_cart=${TOKEN}`, ...over,
});
const sign = (raw: string, secret = 'secret') => createHmac('sha256', secret).update(`bodhinox-cart-v1\n${raw}`).digest('base64');
const post = (body: unknown, options: { signature?: string | null; id?: string; headers?: Record<string, string> } = {}) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const signature = options.signature === undefined ? sign(raw) : options.signature;
  const id = options.id ?? STORE;
  // No cookie: the plugin's server calls this, so the proxy's session and CSRF checks never apply.
  const request = new Request(`http://localhost/api/integrations/woocommerce/cart/${id}`, {
    method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', ...(signature ? { 'X-Bodhinox-Signature': signature } : {}), ...options.headers } });
  return POST(request, { params: Promise.resolve({ storeId: id }) });
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WOOCOMMERCE_CART_ENABLED', 'true');
  h.limitOk = true;
  h.keys = [];
  h.resolveWooStore.mockResolvedValue({ accountId: 'a', storeId: STORE, storeUrl: 'https://shop.example.com', consentMetaKey: null, secret: 'secret' });
  h.withTenant.mockResolvedValue('received');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('POST /api/integrations/woocommerce/cart/[storeId]', () => {
  it('does not exist while the switch is off', async () => {
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('WOOCOMMERCE_CART_ENABLED', value);
      expect((await post(cart())).status).toBe(404);
    }
    expect(h.keys).toEqual([]);
    expect(h.resolveWooStore).not.toHaveBeenCalled();
  });

  it('404s a bad id and an unknown store, 429s over the limit', async () => {
    expect((await post(cart(), { id: 'nope' })).status).toBe(404);
    h.resolveWooStore.mockResolvedValueOnce(null);
    expect((await post(cart())).status).toBe(404);
    h.limitOk = false;
    expect((await post(cart())).status).toBe(429);
    expect(h.keys).toEqual([`wooCart:${STORE}`, `wooCart:${STORE}`]);
  });

  it('413s over 32 KB, by header and by what really arrives', async () => {
    expect((await post(cart(), { headers: { 'content-length': '40000' } })).status).toBe(413);
    expect((await post('x'.repeat(32_769))).status).toBe(413);
    expect(h.resolveWooStore).not.toHaveBeenCalled();
  });

  it('401s a missing or malformed signature before any lookup, and a wrong one', async () => {
    for (const signature of [null, 'abc', 'f'.repeat(64)]) expect((await post(cart(), { signature })).status).toBe(401);
    expect(h.resolveWooStore).not.toHaveBeenCalled();
    const raw = JSON.stringify(cart());
    expect((await post(raw, { signature: sign(raw, 'other') })).status).toBe(401);
    // An order webhook signature (no prefix) made with the right secret.
    expect((await post(raw, { signature: createHmac('sha256', 'secret').update(raw).digest('base64') })).status).toBe(401);
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('refuses stale, unreadable and foreign carts with a code and stores nothing', async () => {
    const answer = async (body: unknown) => { const res = await post(body); return [res.status, (await res.json()).code]; };
    expect(await answer(cart({ sent_at: now() - 3700 }))).toEqual([401, 'stale']);
    expect(await answer('{')).toEqual([400, 'json_invalid']);
    expect(await answer(cart({ v: 2 }))).toEqual([400, 'version_invalid']);
    expect(await answer(cart({ recovery_url: 'https://shop.example.com.evil.com/' }))).toEqual([400, 'recovery_url_invalid']);
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('answers a ping without storing anything, and a cart after the commit', async () => {
    const ping = await post({ v: 1, type: 'ping', sent_at: now() });
    expect([ping.status, await ping.json()]).toEqual([200, { status: 'ok' }]);
    expect(h.withTenant).not.toHaveBeenCalled();
    const res = await post(cart());
    expect([res.status, await res.json()]).toEqual([200, { status: 'received' }]);
    expect(h.withTenant.mock.calls[0][0]).toEqual({ accountId: 'a', role: 'owner' });
    expect(h.withTenant.mock.calls[0][2]).toBe('worker');
  });

  it('503s a failure and logs only the error name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.withTenant.mockRejectedValue(new TypeError(`+919876543210 ${TOKEN}`));
    expect((await post(cart())).status).toBe(503);
    expect(log.mock.calls).toEqual([['[woocommerce] cart processing failed', 'TypeError']]);
  });
});
