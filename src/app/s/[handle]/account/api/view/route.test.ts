// The product view route (v1.4-b): off = 404 before anything, Origin checked, an unknown visitor learns nothing and stores nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ read: vi.fn(), record: vi.fn() }));
vi.mock('@/lib/commerce/shop-customer', () => ({ readAsCustomer: h.read }));
vi.mock('@/lib/commerce/browse-reminder', () => ({ recordProductViewTx: h.record }));

import { SHOP_BURST } from '@/app/api/public/shop/_lib/public';
import { CUSTOMER_COOKIE } from '@/lib/commerce/shop-customer-cookie';
import { POST } from './route';

const TOKEN = 'a'.repeat(43);
const CUSTOMER = { contactId: 'c' };
const call = ({ origin = 'https://app.example.test', cookie = `${CUSTOMER_COOKIE}=${TOKEN}`, body = { productId: 'p', cart: true, contactId: 'someone' } as unknown, ip = '203.0.113.1' } = {}) =>
  POST(new Request('https://app.example.test/s/shop/account/api/view', {
    method: 'POST', headers: { 'content-type': 'application/json', origin, cookie, 'x-forwarded-for': ip }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ handle: 'my-shop' }) });

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('BROWSE_REMINDER_ENABLED', 'true');
  h.record.mockResolvedValue({ ok: true });
  h.read.mockImplementation(async (_handle, token, work) => (token ? { customer: CUSTOMER, value: await work('tx', CUSTOMER) } : { customer: null }));
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /s/<handle>/account/api/view', () => {
  it('is a 404 with the switch off, before any work', async () => {
    vi.stubEnv('BROWSE_REMINDER_ENABLED', '');
    const res = await call();
    expect([res.status, (await res.json()).code]).toEqual([404, 'not_found']);
    expect(h.read).not.toHaveBeenCalled();
  });

  it('refuses another site', async () => {
    expect((await call({ origin: 'https://evil.example' })).status).toBe(403);
    expect(h.read).not.toHaveBeenCalled();
  });

  it('has its own burst budget, apart from checkout', async () => {
    let status = 200;
    for (let i = 0; i <= SHOP_BURST.mutate.limit; i++) ({ status } = await call({ ip: '203.0.113.77' }));
    expect(status).toBe(200);
  });

  it('passes only the product and the cart flag; the buyer comes from the cookie', async () => {
    const res = await call();
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(h.read).toHaveBeenCalledWith('my-shop', TOKEN, expect.any(Function));
    expect(h.record).toHaveBeenCalledExactlyOnceWith('tx', CUSTOMER, { productId: 'p', cart: true });
  });

  it('answers the same to a visitor who is not signed in and stores nothing; a hidden shop is a 404', async () => {
    const res = await call({ cookie: '' });
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(h.record).not.toHaveBeenCalled();
    h.read.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});
