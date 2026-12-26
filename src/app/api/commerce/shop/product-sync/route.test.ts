import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Backlog 333: who may turn a product sync on, what a request may hold, and that a key needs the admin's agreement.
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const STORE = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, csrfOk: true, save: vi.fn(), status: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }),
  assertMutation: async () => { if (!h.csrfOk) { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError('csrf'); } },
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: async () => {} }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ tx: true }) }));
vi.mock('@/lib/commerce/catalogue/platform-import-job', () => ({ platformStatus: h.status }));
vi.mock('@/lib/commerce/catalogue/product-sync', () => ({ productSyncEnabled: () => process.env.PRODUCT_SYNC_ENABLED === 'true', saveProductSync: h.save }));

import { PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://localhost/x', { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
const ON = { platform: 'shopify', on: true, mode: 'prices', stock: false };
const WOO = { platform: 'woocommerce', store_id: STORE, on: true, mode: 'everything', stock: true };
const KEY = { consumer_key: ' ck_abcdefgh ', consumer_secret: 'cs_abcdefgh' };
const before = process.env.PRODUCT_SYNC_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'admin', limited: false, csrfOk: true });
  h.status.mockResolvedValue({ sync: {} });
  process.env.PRODUCT_SYNC_ENABLED = 'true';
});
afterAll(() => { if (before === undefined) delete process.env.PRODUCT_SYNC_ENABLED; else process.env.PRODUCT_SYNC_ENABLED = before; });

describe('PUT /api/commerce/shop/product-sync', () => {
  it('keeps agents and viewers out, and a request without the CSRF proof', async () => {
    for (const role of ['agent', 'viewer']) { h.role = role; expect((await put(ON)).status).toBe(403); }
    h.role = 'admin'; h.csrfOk = false;
    expect((await put(ON)).status).toBe(403);
    h.csrfOk = true; h.limited = true;
    expect((await put(ON)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('passes on fixed fields only', async () => {
    expect((await put({ ...ON, account_id: STORE, url: 'http://169.254.169.254' })).status).toBe(200);
    expect(h.save).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER }), { platform: 'shopify', on: true, mode: 'prices', stock: false, key: null });
    expect((await put({ ...WOO, ...KEY, keep_key: true })).status).toBe(200);
    expect(h.save).toHaveBeenLastCalledWith(expect.anything(), { platform: 'woocommerce', storeId: STORE, on: true, mode: 'everything', stock: true, key: { key: 'ck_abcdefgh', secret: 'cs_abcdefgh' } });
  });

  it('refuses a key without the agreement to keep it, and anything malformed', async () => {
    for (const body of [null, { ...WOO, ...KEY }, { ...WOO, ...KEY, keep_key: 'yes' }, { ...WOO, consumer_key: 'ck_abcdefgh', keep_key: true }, { ...WOO, store_id: 'x' },
      { ...ON, platform: 'magento' }, { ...ON, mode: 'all' }, { ...ON, stock: 'yes' }, { ...ON, on: 1 }]) expect((await put(body)).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('turns nothing on while the switch is off, but still turns off', async () => {
    delete process.env.PRODUCT_SYNC_ENABLED;
    expect((await put(ON)).status).toBe(404);
    expect(h.save).not.toHaveBeenCalled();
    expect((await put({ platform: 'shopify', on: false })).status).toBe(200);
    expect(h.save).toHaveBeenCalledOnce();
  });
});
