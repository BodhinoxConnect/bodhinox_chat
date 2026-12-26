// fix-g: stores connected before refunds/create was a topic are subscribed again, once per store.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', STORE = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  stores: [] as unknown[], row: [] as unknown[], queued: [] as unknown[][], listed: 0, saved: vi.fn(async () => 1),
  register: vi.fn(), listingError: '', token: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => {
      h.listed++;
      if (h.listingError) throw new Error(h.listingError);
      return h.stores;
    },
    $executeRaw: async (...args: unknown[]) => { h.queued.push(args); return 1; },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: async () => h.row, $executeRaw: h.saved }),
}));
vi.mock('./store', () => ({ loadShopifyToken: h.token }));
vi.mock('./admin-api', () => ({ registerWebhooks: h.register, SHOPIFY_REFUND_TOPIC: 'refunds/create' }));

import { resetShopifyResubscribeForTests, runShopifyResubscribe, scheduleShopifyResubscribe, SHOPIFY_RESUBSCRIBE_JOB } from './resubscribe';

const env = { SHOPIFY_API_KEY: 'key', SHOPIFY_API_SECRET: 'test-only', EXTERNAL_ORDERS_ENABLED: 'true', APP_URL: 'https://app.example.test' };
beforeEach(() => {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  Object.assign(h, { stores: [{ account_id: ACCOUNT, store_id: STORE, install: '1700' }], row: [{ shop_domain: 'demo.myshopify.com', install: '1700' }],
    queued: [], listed: 0, listingError: '' });
  h.saved.mockClear();
  h.token.mockReset();
  h.token.mockResolvedValue({ shop: 'demo.myshopify.com', accessToken: 'plain-enc' });
  h.register.mockReset();
  h.register.mockResolvedValue({ failed: [] });
  resetShopifyResubscribeForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('scheduleShopifyResubscribe', () => {
  it('queries and queues nothing while store orders are off', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await scheduleShopifyResubscribe(1_000, true)).toBe(0);
    expect([h.listed, h.queued.length]).toEqual([0, 0]);
  });

  it('without the Shopify key or secret it queues nothing and says once an hour how many stores wait', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.stubEnv('SHOPIFY_API_SECRET', '');
      expect(await scheduleShopifyResubscribe(1_000)).toBe(0);
      expect(await scheduleShopifyResubscribe(2_000)).toBe(0);
      expect(warn.mock.calls).toEqual([['[shopify] 1 connected store(s) get no refund notices: the worker is missing SHOPIFY_API_SECRET']]);
      vi.stubEnv('SHOPIFY_API_KEY', '');
      await scheduleShopifyResubscribe(1_000 + 60 * 60_000);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toContain('SHOPIFY_API_KEY, SHOPIFY_API_SECRET');
      // No store waits: no line.
      h.stores = [];
      await scheduleShopifyResubscribe(1_000, true);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(h.queued).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it('queues one job per listed store, at most once an hour', async () => {
    expect(await scheduleShopifyResubscribe(1_000)).toBe(1);
    expect(h.queued).toHaveLength(1);
    expect(h.queued[0].slice(1)).toEqual([SHOPIFY_RESUBSCRIBE_JOB, ACCOUNT, JSON.stringify({ storeId: STORE }), `shopify-resub:v2:${STORE}:1700:1970-01-01`]);
    expect(await scheduleShopifyResubscribe(2_000)).toBe(0);
    expect(h.listed).toBe(1);
    expect(await scheduleShopifyResubscribe(1_000 + 60 * 60_000)).toBe(1);
    expect(h.queued[1][4]).toBe(h.queued[0][4]);
    // A store still not subscribed the next day gets a new job, whatever became of the first.
    expect(await scheduleShopifyResubscribe(1_000 + 24 * 60 * 60_000)).toBe(1);
    expect(h.queued[2][4]).toBe(`shopify-resub:v2:${STORE}:1700:1970-01-02`);
  });

  it('waits for the migration, and passes on any other error', async () => {
    h.listingError = 'function crm_shopify_stores_for_resubscribe(integer) does not exist 42883';
    expect(await scheduleShopifyResubscribe(1_000)).toBe(0);
    h.listingError = 'connection lost';
    await expect(scheduleShopifyResubscribe(1_000, true)).rejects.toThrow('connection lost');
  });
});

describe('runShopifyResubscribe', () => {
  it('registers only the new topic at our address and then saves the version', async () => {
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: STORE })).toBe('subscribed');
    expect(h.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      shop: 'demo.myshopify.com', accessToken: 'plain-enc', address: 'https://app.example.test/api/integrations/shopify/webhooks', topics: ['refunds/create'],
    }));
    expect(h.saved).toHaveBeenCalledTimes(1);
  });

  it('does not count when the store was reinstalled meanwhile', async () => {
    h.saved.mockResolvedValueOnce(0);
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: STORE })).toBe('skipped');
  });

  it('fails the job without saving the version when one topic was not registered', async () => {
    h.register.mockResolvedValueOnce({ failed: ['refunds/create'] });
    await expect(runShopifyResubscribe(ACCOUNT, { storeId: STORE })).rejects.toThrow('incomplete');
    expect(h.saved).not.toHaveBeenCalled();
  });

  it('makes no call for a store that has to be connected again, and retries when its access could not be renewed', async () => {
    h.token.mockResolvedValueOnce(null);
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: STORE })).toBe('skipped');
    h.token.mockRejectedValueOnce(new Error('try again'));
    await expect(runShopifyResubscribe(ACCOUNT, { storeId: STORE })).rejects.toThrow('try again');
    expect(h.register).not.toHaveBeenCalled();
  });

  it('skips a store that is gone or done, a bad payload, and everything while off', async () => {
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: 'x' })).toBe('skipped');
    h.row = [];
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: STORE })).toBe('skipped');
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await runShopifyResubscribe(ACCOUNT, { storeId: STORE })).toBe('off');
    expect(h.register).not.toHaveBeenCalled();
  });
});
