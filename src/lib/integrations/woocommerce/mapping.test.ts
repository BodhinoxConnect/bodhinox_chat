import { describe, expect, it } from 'vitest';
import {
  buildWooCommerceInputs,
  isWooTopic,
  parseWooOrder,
  wooEventPayload,
  wooMarketingConsent,
  wooOrderEvents,
  wooPhoneToInternational,
} from './mapping';
import { normalizeStoreUrl } from './stores';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';

const orderBody = (over: Record<string, unknown> = {}) => ({
  id: 1001,
  number: '1001',
  status: 'processing',
  currency: 'INR',
  total: '1499.50',
  date_paid_gmt: '2026-11-02T10:00:00',
  payment_method_title: 'UPI',
  payment_url: 'https://shop.example.com/checkout/order-pay/1001',
  billing: { first_name: 'Asha', last_name: 'Rao', phone: '098765 43210', email: 'asha@example.com', country: 'IN', address_1: 'secret street' },
  shipping: { phone: '' },
  line_items: [{ quantity: 2, name: 'Tea' }, { quantity: 1, name: 'Cup' }],
  meta_data: [{ id: 1, key: '_wa_opt_in', value: 'yes' }],
  ...over,
});

describe('parseWooOrder', () => {
  it('reads the fields we use and nothing else', () => {
    const o = parseWooOrder(orderBody())!;
    expect(o).toMatchObject({ id: '1001', number: '1001', status: 'processing', currency: 'INR', total: '1499.50', itemCount: 3 });
    expect(JSON.stringify(o)).not.toContain('secret street');
  });

  it('accepts the legacy { order } wrapper and refuses bodies without a numeric id', () => {
    expect(parseWooOrder({ order: orderBody() })?.id).toBe('1001');
    expect(parseWooOrder({ id: 'abc' })).toBeNull();
    expect(parseWooOrder(null)).toBeNull();
    expect(parseWooOrder([])).toBeNull();
  });

  it('drops a non-https payment url', () => {
    expect(parseWooOrder(orderBody({ payment_url: 'http://shop.example.com/pay' }))?.paymentUrl).toBeNull();
  });
});

describe('wooOrderEvents', () => {
  it('maps topics and statuses', () => {
    expect(wooOrderEvents('order.created', { status: 'pending', datePaid: null })).toEqual(['order_created']);
    expect(wooOrderEvents('order.created', { status: 'processing', datePaid: '2026-11-02' })).toEqual(['order_created', 'order_paid']);
    expect(wooOrderEvents('order.updated', { status: 'processing', datePaid: '2026-11-02' })).toEqual(['order_paid']);
    expect(wooOrderEvents('order.updated', { status: 'completed', datePaid: null })).toEqual(['order_fulfilled']);
    expect(wooOrderEvents('order.updated', { status: 'cancelled', datePaid: null })).toEqual(['order_cancelled']);
    expect(wooOrderEvents('order.updated', { status: 'on-hold', datePaid: null })).toEqual([]);
  });

  it('does not call an unpaid cash-on-delivery order paid', () => {
    expect(wooOrderEvents('order.updated', { status: 'processing', datePaid: null })).toEqual([]);
  });

  it('knows its topics', () => {
    expect(isWooTopic('order.created')).toBe(true);
    expect(isWooTopic('product.updated')).toBe(false);
  });
});

describe('the cart token on an order', () => {
  it('is read from a placed order with the switch on, never from a draft', () => {
    const token = 'a'.repeat(32), meta_data = [{ key: 'bodhinox_cart_token', value: token }];
    const payload = (status: string, on: boolean) => wooEventPayload(parseWooOrder(orderBody({ status, meta_data }))!, 'https://shop.example.com', on);
    expect(payload('pending', true).checkout_token).toBe(token);
    expect(payload('checkout-draft', true).checkout_token).toBeUndefined();
    expect(payload('pending', false).checkout_token).toBeUndefined();
  });
});

describe('wooPhoneToInternational', () => {
  it('keeps international numbers and completes national ones from the billing country', () => {
    expect(wooPhoneToInternational('+91 98765 43210', 'US')).toBe('+919876543210');
    expect(wooPhoneToInternational('0091 98765 43210', '')).toBe('+919876543210');
    expect(wooPhoneToInternational('098765 43210', 'IN')).toBe('+919876543210');
    expect(wooPhoneToInternational('9876543210', 'IN')).toBe('+919876543210');
    expect(wooPhoneToInternational('919876543210', 'IN')).toBe('+919876543210');
    expect(wooPhoneToInternational('(415) 555-1212', 'US')).toBe('+14155551212');
    expect(wooPhoneToInternational('07911 123456', 'GB')).toBe('+447911123456');
  });

  it('refuses to guess without a known country, and refuses junk', () => {
    expect(wooPhoneToInternational('9876543210', '')).toBeNull();
    expect(wooPhoneToInternational('9876543210', 'XX')).toBeNull();
    expect(wooPhoneToInternational('call me', 'IN')).toBeNull();
    expect(wooPhoneToInternational('', 'IN')).toBeNull();
  });
});

describe('wooMarketingConsent', () => {
  const meta = [{ key: '_wa_opt_in', value: 'yes' }, { key: 'no_key', value: 'no' }, { key: 'b', value: false }, { key: 'odd', value: { x: 1 } }];
  it('reads the configured key only', () => {
    expect(wooMarketingConsent(meta, null)).toBeNull();
    expect(wooMarketingConsent(meta, '_wa_opt_in')).toBe(true);
    expect(wooMarketingConsent(meta, 'no_key')).toBe(false);
    expect(wooMarketingConsent(meta, 'b')).toBe(false);
    expect(wooMarketingConsent(meta, 'odd')).toBeNull();
    expect(wooMarketingConsent(meta, 'missing')).toBeNull();
  });
});

describe('wooEventPayload', () => {
  it('keeps exact minor units and drops unreadable totals', () => {
    const o = parseWooOrder(orderBody())!;
    expect(wooEventPayload(o, 'https://shop.example.com')).toEqual({
      order_id: '1001', order_number: '1001', order_status: 'processing', item_count: 3, store_url: 'https://shop.example.com',
      currency: 'INR', total_minor: 149950, payment_method: 'UPI', payment_url: 'https://shop.example.com/checkout/order-pay/1001',
    });
    // The order's own time, in UTC whatever the server's zone; never later than now.
    const at = (date_created_gmt: string) => wooEventPayload(parseWooOrder(orderBody({ date_created_gmt }))!, 'x').order_created_at;
    expect(at('2026-11-02T09:59:00')).toBe('2026-11-02T09:59:00.000Z');
    expect(at('garbage')).toBeUndefined();
    expect(Date.parse(String(at('2999-01-01T00:00:00')))).toBeLessThanOrEqual(Date.now());
    expect(wooEventPayload(parseWooOrder(orderBody({ currency: 'JPY', total: '1000.00' }))!, 'x').total_minor).toBe(1000);
    expect(wooEventPayload(parseWooOrder(orderBody({ total: '1.999' }))!, 'x').total_minor).toBeUndefined();
    expect(wooEventPayload(parseWooOrder(orderBody({ currency: '' }))!, 'x').currency).toBeUndefined();
  });
});

describe('buildWooCommerceInputs', () => {
  it('builds deduplicated recordCommerceEvent inputs per order event', () => {
    const order = parseWooOrder(orderBody())!;
    const inputs = buildWooCommerceInputs({
      accountId: ACCOUNT, storeId: STORE, storeUrl: 'https://shop.example.com', consentMetaKey: '_wa_opt_in', topic: 'order.created', order,
    });
    expect(inputs.map((i) => i.event)).toEqual(['order_created', 'order_paid']);
    expect(inputs[1]).toMatchObject({
      accountId: ACCOUNT, source: 'woocommerce', externalId: '1001', dedupeKey: `woocommerce:${STORE}:1001:order_paid`,
      phone: '+919876543210', name: 'Asha Rao', email: 'asha@example.com', marketingConsent: true,
    });
  });

  it('falls back to the shipping phone and leaves consent unknown without a key', () => {
    const order = parseWooOrder(orderBody({ billing: { phone: '', country: 'IN' }, shipping: { phone: '+919000000001' } }))!;
    const [input] = buildWooCommerceInputs({
      accountId: ACCOUNT, storeId: STORE, storeUrl: 'https://s.example', consentMetaKey: null, topic: 'order.updated', order,
    });
    expect(input).toMatchObject({ event: 'order_paid', phone: '+919000000001', marketingConsent: null, name: null });
  });

  it('reads the WordPress plugin meta only when told to, and a configured consent key wins (v1.4-c)', () => {
    const token = 'c'.repeat(32);
    const meta = (cartToken: unknown, optin: string) => [{ key: 'bodhinox_cart_token', value: cartToken }, { key: 'bodhinox_whatsapp_optin', value: optin }, { key: '_wa', value: 'no' }];
    const build = (meta_data: unknown, pluginMeta: boolean | undefined, consentMetaKey: string | null = null) => buildWooCommerceInputs({
      accountId: ACCOUNT, storeId: STORE, storeUrl: 'https://s.example', consentMetaKey, topic: 'order.updated', order: parseWooOrder(orderBody({ meta_data }))!, pluginMeta })[0];
    expect(build(meta(token, 'yes'), true)).toMatchObject({ marketingConsent: true, payload: { checkout_token: token } });
    expect(build(meta(token, 'no'), true)).toMatchObject({ marketingConsent: false, marketingDeclined: true });
    expect(build([], true)).toMatchObject({ marketingConsent: null, marketingDeclined: false });
    expect(build(meta(token, 'yes'), true, '_wa').marketingConsent).toBe(false);
    for (const bad of ['short', 5, null, 'x y'.repeat(8)]) expect(build(meta(bad, 'yes'), true).payload).not.toHaveProperty('checkout_token');
    // Off: the same output as an order without the plugin.
    for (const off of [false, undefined]) expect(build(meta(token, 'yes'), off)).toEqual(build([], undefined));
  });
});

describe('normalizeStoreUrl', () => {
  it('normalises and refuses bad urls', () => {
    expect(normalizeStoreUrl('https://Shop.Example.com/store/')).toBe('https://shop.example.com/store');
    expect(normalizeStoreUrl(' http://shop.example.com ')).toBe('http://shop.example.com');
    expect(normalizeStoreUrl('ftp://shop.example.com')).toBeNull();
    expect(normalizeStoreUrl('https://user:pw@shop.example.com')).toBeNull();
    expect(normalizeStoreUrl('https://intranet')).toBeNull();
    expect(normalizeStoreUrl('not a url')).toBeNull();
    expect(normalizeStoreUrl(42)).toBeNull();
  });
});

describe('the fields read for saving the order', () => {
  it('reads them as the store sent them, and leaves them empty when absent', () => {
    expect(parseWooOrder(orderBody({
      payment_method: 'cod', total_tax: '18.00', shipping_total: '40.00', discount_total: '5.00', prices_include_tax: false,
      date_created_gmt: '2026-12-01T09:00:00', date_modified_gmt: '2026-12-01T10:00:00',
      line_items: [{ name: 'Soap', sku: 'S-1', quantity: 2, subtotal: '200.00', total: '190.00' }, 'junk'],
    }))).toMatchObject({
      paymentMethod: 'cod', totalTax: '18.00', shippingTotal: '40.00', discountTotal: '5.00', pricesIncludeTax: false,
      dateCreated: '2026-12-01T09:00:00', dateModified: '2026-12-01T10:00:00', itemCount: 2,
      lineItems: [{ name: 'Soap', sku: 'S-1', quantity: 2, subtotal: '200.00', total: '190.00' }, { name: '', sku: '', subtotal: '', total: '' }],
    });
    expect(parseWooOrder({ id: 1 })).toMatchObject({
      paymentMethod: '', totalTax: '', pricesIncludeTax: null, dateCreated: null, dateModified: null, lineItems: [],
    });
    expect(parseWooOrder({ id: 1, line_items: Array.from({ length: 600 }, () => ({ quantity: 1 })) })!.lineItems).toHaveLength(500);
  });

  it('reads the refunds, and null when the body does not list them', () => {
    expect(parseWooOrder({ id: 1 })!.refunds).toBeNull();
    expect(parseWooOrder({ id: 1, refunds: {} })!.refunds).toBeNull();
    expect(parseWooOrder({ id: 1, refunds: [{ id: 7, reason: 'private words', total: '-10.00' }, { total: '-1.00' }, 'junk'] })!.refunds)
      .toEqual([{ id: '7', total: '-10.00' }]);
  });
});
