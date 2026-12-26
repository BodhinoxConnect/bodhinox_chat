import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureFetch, loadProviderFixture } from '@/test/fixtures/providers';

const h = vi.hoisted(() => ({ loadShopifyToken: vi.fn(), apply: vi.fn(async () => 'updated'), orders: [] as unknown[], queue: vi.fn(async () => 1) }));
vi.mock('./store', () => ({ loadShopifyToken: h.loadShopifyToken }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $executeRaw: h.queue }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: async () => h.orders }) }));
vi.mock('../external-orders', async (actual) => ({ ...(await actual<object>()), applyExternalRefundTx: h.apply }));

import { runShopifyRefundSync } from './refunds';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', shop = 'demo.myshopify.com', orderId = '450789469';
const fx = (name: string) => loadProviderFixture('shopify', name);
const run = (fetchImpl: unknown = vi.fn(), payload: Record<string, unknown> = { shop, orderId }) =>
  runShopifyRefundSync(ACCOUNT, payload, { fetchImpl: fetchImpl as typeof fetch });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
  h.loadShopifyToken.mockResolvedValue({ shop, accessToken: 'test-only-token' });
  h.orders = [{ currency: 'INR' }];
});
afterEach(() => vi.unstubAllEnvs());

describe('runShopifyRefundSync', () => {
  it('does nothing while the switch is off', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await run()).toBe('off');
    expect(h.loadShopifyToken).not.toHaveBeenCalled();
  });

  it('makes no call for a bad payload, another shop, a removed store or an order that was never saved', async () => {
    const f = vi.fn();
    for (const payload of [{}, { shop, orderId: 1 }, { shop, orderId: 'x' }, { shop: 'evil.example.com', orderId }]) expect(await run(f, payload)).toBe('invalid');
    expect(h.loadShopifyToken).not.toHaveBeenCalled();
    expect(await run(f, { shop: 'other.myshopify.com', orderId })).toBe('store_gone');
    h.loadShopifyToken.mockResolvedValueOnce(null);
    expect(await run(f)).toBe('store_gone');
    h.orders = [];
    expect(await run(f)).toBe('order_not_saved');
    expect(h.queue).toHaveBeenCalledTimes(1);
    expect(await run(f, { shop, orderId, recheck: true })).toBe('order_not_saved');
    expect(h.queue).toHaveBeenCalledTimes(1);
    expect(f).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('saves the fetched total, never an amount from the job', async () => {
    const f = fixtureFetch([fx('admin-graphql-order-refund-partial'), fx('admin-graphql-order-refund-full')]);
    expect(await run(f, { shop, orderId, amount: '99999.00' })).toBe('updated');
    expect(h.apply).toHaveBeenLastCalledWith(expect.anything(), ACCOUNT,
      { source: 'shopify', externalId: orderId, storeId: shop, refundedMinor: 12050, full: false, monotonic: true });
    await run(f);
    expect(h.apply).toHaveBeenLastCalledWith(expect.anything(), ACCOUNT, expect.objectContaining({ refundedMinor: 50000, full: true }));
  });

  it('retries a passing problem and writes nothing for a refusal, an unknown order or another currency', async () => {
    await expect(run(fixtureFetch([fx('admin-graphql-throttled')]))).rejects.toThrow('must be retried');
    expect(await run(fixtureFetch([fx('admin-graphql-order-null')]))).toBe('not_found');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run(fixtureFetch([fx('admin-unauthorized')]))).toBe('denied');
    expect(log.mock.calls).toEqual([['[shopify] refund fetch denied']]);
    log.mockRestore();
    // Refused only because the token was replaced meanwhile: tried again with the new one.
    h.loadShopifyToken.mockResolvedValueOnce({ shop, accessToken: 'old' }).mockResolvedValueOnce({ shop, accessToken: 'new' });
    await expect(run(fixtureFetch([fx('admin-unauthorized')]))).rejects.toThrow('must be retried');
    h.orders = [{ currency: 'USD' }];
    expect(await run(fixtureFetch([fx('admin-graphql-order-refund-partial')]))).toBe('currency_mismatch');
    expect(h.apply).not.toHaveBeenCalled();
  });
});
