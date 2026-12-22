import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  resolveShopifyStores: vi.fn(),
  claimWebhookReceipt: vi.fn(),
  markWebhookReceiptProcessed: vi.fn(async () => {}),
  recordCommerceEvent: vi.fn(),
  emitOrderCreated: vi.fn(async () => true),
  emitOrderPaid: vi.fn(async () => true),
  committed: false,
  upsertExternalOrder: vi.fn(async () => ({ orderId: 'o1', created: true })),
}));
const tx = vi.hoisted(() => ({ $queryRaw: vi.fn(async () => [{ marketing_opt_in_only: false }]) }));

vi.mock('./store', () => ({ resolveShopifyStores: h.resolveShopifyStores, stopShopifyStore: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (t: unknown) => unknown) => {
    h.committed = false;
    const out = await op(tx);
    h.committed = true;
    return out;
  },
}));
vi.mock('@/lib/commerce/webhook-receipts', () => ({
  claimWebhookReceipt: h.claimWebhookReceipt,
  markWebhookReceiptProcessed: h.markWebhookReceiptProcessed,
}));
vi.mock('@/lib/commerce/event-rules', () => ({ recordCommerceEvent: h.recordCommerceEvent }));
vi.mock('@/lib/webhooks/commerce-events', () => ({ emitOrderCreated: h.emitOrderCreated, emitOrderPaid: h.emitOrderPaid }));
vi.mock('../external-orders', async (actual) => ({ ...(await actual<object>()), upsertExternalOrder: h.upsertExternalOrder }));

import { mapTopic, processShopifyWebhook, SUPPORTED_TOPICS } from './webhooks';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const shop = 'demo.myshopify.com';
const order = {
  id: 450789469, name: '#1001', currency: 'INR', total_price: '1234.50', financial_status: 'paid', phone: '+919876543210',
  line_items: [{ quantity: 2 }], customer: { id: 7, first_name: 'Asha', last_name: 'Rao', email: 'asha@example.com' },
};
let hook = 0;
const deliver = (topic: string, body: Record<string, unknown> = order) => processShopifyWebhook({ topic, shop, webhookId: `w${++hook}`, body });

beforeEach(() => {
  vi.clearAllMocks();
  h.resolveShopifyStores.mockResolvedValue([{ account_id: ACCOUNT, store_id: 's1', active: true }]);
  h.claimWebhookReceipt.mockResolvedValue({ id: 'r1', duplicate: false });
  h.recordCommerceEvent.mockResolvedValue({ eventId: 'e1', duplicate: false, status: 'skipped', reason: 'no_rule', contactId: 'c1', scheduledFor: null });
  h.emitOrderCreated.mockImplementation(async () => {
    expect(h.committed).toBe(true);
    return true;
  });
});

describe('Shopify order events → outbound order webhooks', () => {
  it('emits order.created once for a newly recorded orders/create, after the transaction commits', async () => {
    expect(await deliver('orders/create')).toBe('recorded');
    expect(h.emitOrderCreated).toHaveBeenCalledTimes(1);
    expect(h.emitOrderPaid).not.toHaveBeenCalled();
    expect(h.emitOrderCreated).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({
      source: 'shopify', externalId: '450789469', orderNumber: '#1001', status: 'paid', totalMinor: 123450, currency: 'INR',
      itemCount: 2, contactId: 'c1', customerName: 'Asha Rao', customerPhone: '+919876543210',
    }));
    // No email or address in the outbound data.
    expect(JSON.stringify(h.emitOrderCreated.mock.calls)).not.toContain('asha@example.com');
  });

  it('emits order.paid for orders/paid', async () => {
    expect(await deliver('orders/paid')).toBe('recorded');
    expect(h.emitOrderPaid).toHaveBeenCalledTimes(1);
    expect(h.emitOrderCreated).not.toHaveBeenCalled();
  });

  it('emits nothing for a repeated order event (same dedupe key), a redelivery or other topics', async () => {
    h.recordCommerceEvent.mockResolvedValueOnce({ eventId: 'e1', duplicate: true, status: 'scheduled', reason: null, contactId: 'c1', scheduledFor: null });
    expect(await deliver('orders/paid')).toBe('recorded');
    h.claimWebhookReceipt.mockResolvedValueOnce({ id: 'r1', duplicate: true });
    expect(await deliver('orders/create')).toBe('duplicate');
    expect(await deliver('orders/fulfilled')).toBe('recorded');
    expect(await deliver('orders/create', { ...order, id: 'not-a-number' })).toBe('ignored');
    expect(h.emitOrderCreated).not.toHaveBeenCalled();
    expect(h.emitOrderPaid).not.toHaveBeenCalled();
  });

  it('still answers recorded when the webhook enqueue fails', async () => {
    h.emitOrderPaid.mockRejectedValueOnce(new Error('queue down'));
    expect(await deliver('orders/paid')).toBe('recorded');
  });
});

describe('saving the order itself (EXTERNAL_ORDERS_ENABLED)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('switch off: never saves the order, and emits as before', async () => {
    for (const value of ['', 'false', '1']) {
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', value);
      await deliver('orders/create');
    }
    expect(h.upsertExternalOrder).not.toHaveBeenCalled();
    expect(h.emitOrderCreated).toHaveBeenCalledTimes(3);
  });

  it('switch on: saves into the resolved workspace with the event contact before the receipt is processed, and does not emit directly', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    h.upsertExternalOrder.mockImplementationOnce(async () => {
      expect(h.committed).toBe(false);
      expect(h.markWebhookReceiptProcessed).not.toHaveBeenCalled();
      return { orderId: 'o1', created: true };
    });
    expect(await deliver('orders/create', { ...order, account_id: 'someone-else' })).toBe('recorded');
    expect(h.upsertExternalOrder).toHaveBeenCalledExactlyOnceWith(tx, ACCOUNT, expect.objectContaining({ externalId: '450789469', storeId: shop }), 'c1');
    await deliver('orders/paid');
    expect(h.emitOrderCreated).not.toHaveBeenCalled();
    expect(h.emitOrderPaid).not.toHaveBeenCalled();
  });

  it('switch on, order not readable: the event is still recorded and the direct webhook still goes out', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    expect(await deliver('orders/create', { ...order, currency: 'rupees' })).toBe('recorded');
    expect(h.recordCommerceEvent).toHaveBeenCalledTimes(1);
    expect(h.upsertExternalOrder).not.toHaveBeenCalled();
    expect(h.emitOrderCreated).toHaveBeenCalledTimes(1);
  });

  it('switch on: an abandoned checkout and a redelivery save nothing; a failed save fails the delivery', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    await deliver('checkouts/create', { ...order, token: 'ck-1' });
    h.claimWebhookReceipt.mockResolvedValueOnce({ id: 'r1', duplicate: true });
    expect(await deliver('orders/create')).toBe('duplicate');
    expect(h.upsertExternalOrder).not.toHaveBeenCalled();
    h.upsertExternalOrder.mockRejectedValueOnce(new Error('database down'));
    await expect(deliver('orders/create')).rejects.toThrow('database down');
    expect(h.emitOrderCreated).not.toHaveBeenCalled();
  });
});

describe('refunds/create (fix-g)', () => {
  const refund = { id: 509562969, order_id: 450789469 };
  afterEach(() => vi.unstubAllEnvs());

  it('is a supported topic but no commerce event, so no rule can message the buyer', () => {
    expect(SUPPORTED_TOPICS).toContain('refunds/create');
    expect(mapTopic('refunds/create')).toBeNull();
  });

  it('is ignored with the switch off, without a store and without a readable order id', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await deliver('refunds/create', refund)).toBe('ignored');
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    for (const order_id of [undefined, null, 'abc', '1 2', { id: 1 }]) expect(await deliver('refunds/create', { ...refund, order_id })).toBe('ignored');
    h.resolveShopifyStores.mockResolvedValueOnce([{ account_id: ACCOUNT, store_id: 's1', active: false }]);
    expect(await deliver('refunds/create', refund)).toBe('ignored');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(h.claimWebhookReceipt).not.toHaveBeenCalled();
  });
});
