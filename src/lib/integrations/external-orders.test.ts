// Store orders (v1.2-a), the pure half: status tables, money, lines and the reasons an order is not saved.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DORMANT_ORDER_SOURCES } from '@/lib/events/trigger-filters';
import type { OrderStatus } from '@/lib/commerce/order-format';
import {
  advanceStatus, EXTERNAL_ORDER_SOURCES, EXTERNAL_STATUS_RANK, externalOrdersEnabled, isExternalOrderSource, mapShopifyOrder, mapWooOrder,
  type ExternalOrderInput,
} from './external-orders';
import { parseWooOrder } from './woocommerce/mapping';

const SHOP = 'demo.myshopify.com', STORE = '22222222-2222-4222-8222-222222222222';
const shopifyBody = (over: Record<string, unknown> = {}) => ({
  id: 450789469, name: '#1001', currency: 'INR', total_price: '1234.50', financial_status: 'pending', fulfillment_status: null, ...over,
});
const shopify = (over: Record<string, unknown> = {}, topic = 'orders/create') => mapShopifyOrder(topic, shopifyBody(over), SHOP);
const saved = (mapped: ExternalOrderInput | { skip: string }) => {
  if ('skip' in mapped) throw new Error(`skipped: ${mapped.skip}`);
  return mapped;
};
const woo = (over: Record<string, unknown> = {}) =>
  mapWooOrder(parseWooOrder({ id: 5001, number: '5001', status: 'pending', currency: 'INR', total: '10.00', ...over })!, STORE);

afterEach(() => vi.unstubAllEnvs());

describe('the switch and the sources', () => {
  it('is on only for exactly "true"', () => {
    for (const [value, on] of [['true', true], ['', false], ['1', false], ['TRUE', false]] as const) {
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', value);
      expect(externalOrdersEnabled()).toBe(on);
    }
  });

  it('names the same sources as the dispatcher skips', () => {
    expect([...EXTERNAL_ORDER_SOURCES]).toEqual([...DORMANT_ORDER_SOURCES]);
    expect(['shopify', 'woocommerce', 'storefront', 'whatsapp', 'manual', null].map(isExternalOrderSource)).toEqual([true, true, false, false, false, false]);
  });
});

describe('advanceStatus', () => {
  it('never moves down or sideways, and cancelled is final', () => {
    const ranked = Object.entries(EXTERNAL_STATUS_RANK) as [OrderStatus, number][];
    for (const [from, a] of ranked)
      for (const [to, b] of ranked) expect(advanceStatus(from, to), `${from} > ${to}`).toBe(b > a ? to : from);
    for (const [to] of ranked) expect(advanceStatus('cancelled', to)).toBe('cancelled');
    expect(advanceStatus('paid', null)).toBe('paid');
    // WooCommerce places a cash on delivery order as pending, then confirms it.
    expect(advanceStatus('awaiting_payment', 'confirmed')).toBe('confirmed');
    expect(advanceStatus('confirmed', 'awaiting_payment')).toBe('confirmed');
  });
});

describe('mapShopifyOrder', () => {
  it.each<[string, Record<string, unknown>, string, OrderStatus, boolean]>([
    ['unpaid', {}, 'orders/create', 'awaiting_payment', false],
    ['authorized', { financial_status: 'authorized' }, 'orders/create', 'awaiting_payment', false],
    ['no status word', { financial_status: null }, 'orders/create', 'awaiting_payment', false],
    ['paid', { financial_status: 'paid' }, 'orders/create', 'paid', true],
    ['partly refunded', { financial_status: 'partially_refunded' }, 'orders/create', 'paid', true],
    ['the paid topic', { financial_status: null }, 'orders/paid', 'paid', true],
    ['refunded', { financial_status: 'refunded', fulfillment_status: 'fulfilled' }, 'orders/fulfilled', 'cancelled', false],
    ['voided', { financial_status: 'voided' }, 'orders/create', 'cancelled', false],
    ['cancelled_at', { cancelled_at: '2026-12-01T10:00:00Z' }, 'orders/create', 'cancelled', false],
    ['the cancelled topic', { financial_status: 'paid' }, 'orders/cancelled', 'cancelled', true],
    ['part shipped', { financial_status: 'paid', fulfillment_status: 'partial' }, 'orders/paid', 'partially_shipped', true],
    ['shipped', { financial_status: 'paid', fulfillment_status: 'fulfilled' }, 'orders/create', 'dispatched', true],
    ['the fulfilled topic', { financial_status: 'paid' }, 'orders/fulfilled', 'dispatched', true],
    ['shipped, not paid yet', {}, 'orders/fulfilled', 'dispatched', false],
    ['cash on delivery', { payment_gateway_names: ['Cash on Delivery (COD)'] }, 'orders/create', 'confirmed', false],
    ['cash on delivery shipped', { payment_gateway_names: ['cash_on_delivery'] }, 'orders/fulfilled', 'dispatched', false],
    ['cash collected', { payment_gateway_names: ['cod'], financial_status: 'paid' }, 'orders/paid', 'paid', true],
  ])('%s', (_name, over, topic, status, paid) => {
    expect(saved(shopify(over, topic))).toMatchObject({ status, paid });
  });

  it('reads cash on delivery from the gateway names only', () => {
    for (const name of ['cod', 'Cash on Delivery (COD)', 'cash-on-delivery'])
      expect(saved(shopify({ payment_gateway_names: [name] })).paymentMethod).toBe('cod');
    for (const names of [['razorpay'], [], null, 'cod', [7]])
      expect(saved(shopify({ payment_gateway_names: names })).paymentMethod).toBe('online');
  });

  it('maps money, number, store word and dates', () => {
    expect(shopify({
      financial_status: 'paid', subtotal_price: '1000.00', total_discounts: '50.00', total_tax: '184.50', taxes_included: false,
      total_shipping_price_set: { shop_money: { amount: '100.00', currency_code: 'INR' } },
      created_at: '2026-12-01T10:00:00+05:30', processed_at: '2026-12-01T10:00:05+05:30', updated_at: '2026-12-02T10:00:00+05:30',
      line_items: [{ title: 'Neem soap', sku: 'NEEM-1', quantity: 2, price: '525.00', total_discount: '50.00' }],
    })).toEqual({
      source: 'shopify', externalId: '450789469', storeId: SHOP, number: '#1001', storeStatus: 'paid', status: 'paid', paid: true,
      paidAt: new Date('2026-12-01T04:30:05Z'), paymentMethod: 'online', currency: 'INR', subtotalMinor: 100000, totalMinor: 123450,
      discountMinor: 5000, shippingMinor: 10000, taxMinor: 18450, taxInclusive: false,
      createdAt: new Date('2026-12-01T04:30:00Z'), updatedAt: new Date('2026-12-02T04:30:00Z'), shippedAt: null,
      items: [{ name: 'Neem soap', sku: 'NEEM-1', quantity: 2, unitPriceMinor: 52500, lineTotalMinor: 100000 }],
    });
    // Cash collected days later: paid when the store says so, not when the order was placed.
    expect(saved(shopify({ processed_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-05T00:00:00Z' }, 'orders/paid')).paidAt)
      .toEqual(new Date('2026-12-05T00:00:00Z'));
  });

  it('knows when the whole order went out: the last shipment that was not cancelled', () => {
    const at = (over: Record<string, unknown>) => saved(shopify(over)).shippedAt;
    const fulfillments = [{ status: 'success', created_at: '2026-12-03T10:00:00+05:30' }, { status: 'cancelled', created_at: '2026-12-09T10:00:00Z' },
      { status: 'success', created_at: '2026-12-04T10:00:00+05:30' }];
    expect(at({ fulfillment_status: 'fulfilled', fulfillments })).toEqual(new Date('2026-12-04T04:30:00Z'));
    expect(at({ fulfillment_status: 'partial', fulfillments })).toBeNull();
    expect(at({ fulfillment_status: 'fulfilled' })).toBeNull();
    expect(at({ fulfillment_status: 'fulfilled', fulfillments: 'x' })).toBeNull();
    const done = { date_completed_gmt: '2026-12-04T10:00:00' };
    expect(saved(woo({ ...done, status: 'completed' })).shippedAt).toEqual(new Date('2026-12-04T10:00:00Z'));
    expect(saved(woo({ ...done, status: 'processing' })).shippedAt).toBeNull();
  });

  it('carries no buyer details', () => {
    const mapped = shopify({ email: 'asha@example.com', phone: '+919800000101', note: 'ring twice', customer: { id: 7, first_name: 'Asha' },
      shipping_address: { address1: '12 Lake Road' } });
    expect(JSON.stringify(mapped)).not.toMatch(/asha|9800000101|ring twice|Lake Road/i);
  });

  it('treats a missing optional amount as 0', () => {
    expect(shopify({ subtotal_price: 'n/a', total_tax: null, total_discounts: '-1' })).toMatchObject({
      subtotalMinor: 0, discountMinor: 0, shippingMinor: 0, taxMinor: 0, taxInclusive: null, createdAt: null, updatedAt: null, items: [],
    });
  });

  it('says why an order is not saved', () => {
    for (const currency of [undefined, '', 'rupees', 'IN', '₹', 7]) expect(shopify({ currency })).toEqual({ skip: 'currency' });
    for (const total_price of [undefined, '', 'free', '-5.00', '1.999', '1e3']) expect(shopify({ total_price })).toEqual({ skip: 'total' });
    for (const id of [undefined, 'abc', '1; DROP', '9'.repeat(41)]) expect(shopify({ id })).toEqual({ skip: 'id' });
    expect(shopify({}, 'checkouts/create')).toEqual({ skip: 'topic' });
  });

  it('caps the lines at 500, drops impossible ones and trims the rest', () => {
    const line = (over: Record<string, unknown>) => ({ title: 'Soap', quantity: 1, price: '1.00', ...over });
    expect(saved(shopify({ line_items: Array.from({ length: 600 }, () => line({})) })).items).toHaveLength(500);
    const { items } = saved(shopify({ line_items: [
      line({ quantity: 0 }), line({ quantity: -1 }), line({ quantity: 1.5 }), line({ quantity: 100_001 }), line({ price: '-1.00' }), 'junk', null,
      line({ title: 'x'.repeat(900) }), line({ title: null, name: 'Nul\u0000l' }), line({ sku: 'has space' }), line({ sku: 's'.repeat(80) }),
      line({ total_discount: '9.00' }), line({ price: undefined }),
    ] }));
    expect(items.map((i) => [i.name?.length, i.sku, i.unitPriceMinor, i.lineTotalMinor])).toEqual([
      [500, null, 100, 100], [4, null, 100, 100], [4, null, 100, 100], [4, null, 100, 100], [4, null, 100, null], [4, null, 0, 0],
    ]);
    // order_items.sku refuses other characters, which would fail the whole delivery.
    expect(saved(shopify({ line_items: [line({ sku: 'AB-1_2.3' })] })).items[0].sku).toBe('AB-1_2.3');
  });
});

describe('mapWooOrder', () => {
  const PAID = '2026-12-01T10:00:00';
  it.each<[string, Record<string, unknown>, OrderStatus | null, boolean, 'online' | 'cod']>([
    ['pending', { status: 'pending' }, 'awaiting_payment', false, 'online'],
    ['on-hold', { status: 'on-hold' }, 'awaiting_payment', false, 'online'],
    ['processing, paid', { status: 'processing', date_paid_gmt: PAID }, 'paid', true, 'online'],
    ['processing, cash on delivery', { status: 'processing', payment_method: 'cod' }, 'confirmed', false, 'cod'],
    ['processing, cash on delivery dated as paid', { status: 'processing', payment_method: 'cod', date_paid_gmt: PAID }, 'confirmed', false, 'cod'],
    ['completed, cash on delivery', { status: 'completed', payment_method: 'cod', date_paid_gmt: PAID }, 'fulfilled', true, 'cod'],
    ['completed', { status: 'completed', date_paid_gmt: PAID }, 'fulfilled', true, 'online'],
    ['completed, never paid', { status: 'completed' }, 'fulfilled', false, 'online'],
    ['cancelled', { status: 'cancelled' }, 'cancelled', false, 'online'],
    ['refunded', { status: 'refunded', date_paid_gmt: PAID }, 'cancelled', false, 'online'],
    ['failed', { status: 'failed' }, 'awaiting_payment', false, 'online'],
    ['a plugin status', { status: 'awaiting-pickup', date_paid_gmt: PAID }, null, false, 'online'],
  ])('%s', (_name, over, status, paid, paymentMethod) => {
    expect(saved(woo(over))).toMatchObject({ status, paid, paymentMethod, storeStatus: over.status });
  });

  it('does not save a draft, a trashed order or one it cannot read', () => {
    for (const status of ['checkout-draft', 'auto-draft', 'trash']) expect(woo({ status })).toEqual({ skip: 'draft' });
    for (const currency of ['', 'R$', '12']) expect(woo({ currency })).toEqual({ skip: 'currency' });
    for (const total of ['', 'free', '-1.00', '1.999']) expect(woo({ total })).toEqual({ skip: 'total' });
  });

  it('keys the order by store and reads the GMT dates as UTC', () => {
    expect(woo({
      status: 'processing', total: '330.00', total_tax: '30.00', shipping_total: '50.00', discount_total: '20.00', prices_include_tax: true,
      date_created_gmt: '2026-12-01T09:00:00', date_modified_gmt: '2026-12-01T10:05:00', date_paid_gmt: PAID,
      line_items: [{ name: 'Tulsi drops', sku: 'TUL', quantity: 3, subtotal: '270.00', total: '250.00' }],
    })).toEqual({
      source: 'woocommerce', externalId: `${STORE}:5001`, storeId: STORE, number: '5001', storeStatus: 'processing', status: 'paid', paid: true,
      paidAt: new Date('2026-12-01T10:00:00Z'), paymentMethod: 'online', currency: 'INR', subtotalMinor: 27000, totalMinor: 33000,
      discountMinor: 2000, shippingMinor: 5000, taxMinor: 3000, taxInclusive: true,
      createdAt: new Date('2026-12-01T09:00:00Z'), updatedAt: new Date('2026-12-01T10:05:00Z'), shippedAt: null, refundedMinor: null,
      items: [{ name: 'Tulsi drops', sku: 'TUL', quantity: 3, unitPriceMinor: 9000, lineTotalMinor: 25000 }],
    });
  });

  it('adds up the refunds of the order, each once, and says nothing when it cannot (fix-g)', () => {
    const refunded = (refunds?: unknown) => saved(woo({ total: '100.00', ...(refunds === undefined ? {} : { refunds }) })).refundedMinor;
    const [a, b] = [{ id: 1, reason: '', total: '-10.00' }, { id: 2, reason: 'late', total: '-5.50' }];
    expect(refunded()).toBeNull();
    expect(refunded([])).toBe(0);
    expect(refunded([a, b])).toBe(1550);
    expect(refunded([a, b, a])).toBe(1550);
    for (const total of ['', 'ten', '--1.00', '1.999']) expect(refunded([a, { id: 3, total }])).toBeNull();
    expect(saved(shopify({ refunds: [a], financial_status: 'partially_refunded' }))).not.toHaveProperty('refundedMinor');
  });

  it('reads whole amounts in a currency without decimals, and caps and drops lines', () => {
    expect(woo({ currency: 'JPY', total: '1000.00' })).toMatchObject({ totalMinor: 1000 });
    const line = { name: 'Soap', quantity: 1, subtotal: '1.00', total: '1.00' };
    expect(saved(woo({ line_items: Array.from({ length: 600 }, () => line) })).items).toHaveLength(500);
    expect(saved(woo({ line_items: [{ ...line, quantity: 0 }, { ...line, subtotal: '-1.00' }, {}, line] })).items).toHaveLength(1);
  });
});
