import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { minimiseCommercePayload } from '@/lib/commerce/event-rules';
import { parseCommerceRuleInput } from '../commerce-rules';
import { isFreshCart, parseWooCart, pinnedRecoveryUrl, wooCartDedupeKey, wooCartEventInput, wooCartStopReason, type WooCart } from './cart';
import { WOO_CART_SIGNATURE_PREFIX, wooCartEnabled } from './cart-config';
import { verifyWooSignature } from './signature';

const TOKEN = 'a'.repeat(32);
const STORE = { accountId: 'acc', storeId: 'store', storeUrl: 'https://shop.example.com/store' };
const body = (over: Record<string, unknown> = {}) => ({
  v: 1, type: 'cart', sent_at: 1_800_000_000, cart_token: TOKEN, phone: '098765 43210', country: 'in', first_name: 'Ravi', last_name: 'K',
  marketing_consent: true, currency: 'INR', total: '1250.50', item_count: 2, first_item: 'Blue shirt',
  recovery_url: `https://shop.example.com/?bodhinox_cart=${TOKEN}`, ...over,
});
const cart = (over: Record<string, unknown> = {}) => parseWooCart(body(over)) as WooCart;

describe('parseWooCart', () => {
  it('accepts the v1 body, a stop and a ping', () => {
    expect(cart()).toMatchObject({ type: 'cart', token: TOKEN, country: 'IN', name: 'Ravi K', consent: true, itemCount: 2 });
    expect(parseWooCart({ v: 1, type: 'emptied', sent_at: 5, cart_token: TOKEN })).toMatchObject({ type: 'emptied', token: TOKEN });
    expect(parseWooCart({ v: 1, type: 'ping', sent_at: 5 })).toEqual({ type: 'ping', sentAt: 5 });
  });

  it.each([
    ['version_invalid', { v: 2 }], ['type_invalid', { type: 'order' }], ['sent_at_invalid', { sent_at: '1800000000' }], ['sent_at_invalid', { sent_at: 1.5 }],
    ['token_invalid', { cart_token: 'short' }], ['token_invalid', { cart_token: `${'a'.repeat(20)}:1` }],
    ['cart_invalid', { marketing_consent: 'yes' }], ['cart_invalid', { marketing_consent: 1 }], ['cart_invalid', { first_item: 'x'.repeat(201) }],
    ['cart_invalid', { phone: '9'.repeat(41) }], ['cart_invalid', { total: '-5' }], ['cart_invalid', { total: 12 }], ['cart_invalid', { item_count: 100_001 }],
    ['cart_invalid', { item_count: 1.5 }], ['cart_invalid', { country: 'I1' }], ['cart_invalid', { currency: 'RUPEE' }],
  ])('refuses %s', (error, over) => {
    expect(parseWooCart(body(over))).toEqual({ error });
  });

  it('refuses what is not an object', () => {
    for (const value of [null, [], 'x', 3]) expect(parseWooCart(value)).toEqual({ error: 'version_invalid' });
  });
});

describe('pinnedRecoveryUrl', () => {
  const store = 'https://shop.example.com/store';
  it('keeps a link on the store host', () => {
    expect(pinnedRecoveryUrl('https://SHOP.example.com/?bodhinox_cart=1', store)).toBe('https://shop.example.com/?bodhinox_cart=1');
    expect(pinnedRecoveryUrl('http://localhost:8080/?c=1', 'http://localhost:8080')).toBe('http://localhost:8080/?c=1');
    expect(pinnedRecoveryUrl('https://localhost:8080/?c=1', 'http://localhost:8080')).toBe('https://localhost:8080/?c=1');
  });
  it.each([
    'https://evil.com/?c=1', 'https://shop.example.com.evil.com/', 'https://sub.shop.example.com/', 'https://shop.example.com:8443/',
    'https://user:pw@shop.example.com/', 'https://shop.example.com@evil.com/', 'http://shop.example.com/', 'javascript:alert(1)', '//shop.example.com/', '',
    `https://shop.example.com/?x=${'a'.repeat(1000)}`, 'https://evil.com\\@shop.example.com/',
  ])('refuses %s', (url) => {
    expect(pinnedRecoveryUrl(url, store)).toBeNull();
  });
});

describe('cart rules', () => {
  it('is fresh for exactly one hour either way', () => {
    const now = 1_800_000_000_000;
    for (const [at, fresh] of [[-3600, true], [3600, true], [-3601, false], [3601, false]] as const)
      expect(isFreshCart(1_800_000_000 + at, now)).toBe(fresh);
  });

  it('says why a cart ends', () => {
    expect(wooCartStopReason(parseWooCart({ v: 1, type: 'emptied', sent_at: 5, cart_token: TOKEN }) as WooCart)).toBe('cart_emptied');
    expect(wooCartStopReason(parseWooCart({ v: 1, type: 'ordered', sent_at: 5, cart_token: TOKEN }) as WooCart)).toBe('checkout_completed');
    expect(wooCartStopReason(cart({ item_count: 0 }))).toBe('cart_emptied');
    expect(wooCartStopReason(cart({ marketing_consent: false }))).toBe('no_marketing_consent');
    expect(wooCartStopReason(cart({ country: '' }))).toBe('no_phone');
    expect(wooCartStopReason(cart())).toBeNull();
  });

  it('builds the event with only the allowed fields and an international phone', () => {
    const input = wooCartEventInput(STORE, parseWooCart({ ...body(), email: 'a@b.co', address: 'Street 1', line_items: [1] }) as WooCart,
      `https://shop.example.com/?bodhinox_cart=${TOKEN}`, 1_800_000_100_000);
    expect(input).toEqual({
      accountId: 'acc', source: 'woocommerce', event: 'checkout_abandoned', externalId: TOKEN, dedupeKey: `woocommerce:store:cart:${TOKEN}`,
      phone: '+919876543210', name: 'Ravi K', marketingConsent: true,
      payload: { checkout_token: TOKEN, checkout_url: `https://shop.example.com/?bodhinox_cart=${TOKEN}`, store_url: STORE.storeUrl, item_count: 2,
        cart_seen_at: 1_800_000_000, consent_at: '2027-01-15T08:00:00.000Z', first_item: 'Blue shirt', currency: 'INR', total_minor: 125050 },
    });
    expect(minimiseCommercePayload(input.payload, input.name)).toMatchObject({ customer_name: 'Ravi K', total: expect.stringContaining('1,250.50') });
    expect(wooCartDedupeKey('s', TOKEN)).toBe(`woocommerce:s:cart:${TOKEN}`);
  });

  it('never lets a fast store clock push the reminder back', () => {
    expect(wooCartEventInput(STORE, cart(), 'x', 1_799_999_000_000).payload).toMatchObject({ cart_seen_at: 1_799_999_000, consent_at: '2027-01-15T07:43:20.000Z' });
  });
});

describe('signatures', () => {
  const raw = JSON.stringify(body());
  const sign = (text: string) => createHmac('sha256', 's3cret').update(text).digest('base64');
  it('keeps cart and order webhook signatures apart', () => {
    expect(verifyWooSignature(WOO_CART_SIGNATURE_PREFIX + raw, sign(WOO_CART_SIGNATURE_PREFIX + raw), 's3cret')).toBe(true);
    expect(verifyWooSignature(WOO_CART_SIGNATURE_PREFIX + raw, sign(raw), 's3cret')).toBe(false);
    expect(verifyWooSignature(raw, sign(WOO_CART_SIGNATURE_PREFIX + raw), 's3cret')).toBe(false);
  });
});

describe('the store message for an abandoned WooCommerce cart', () => {
  const rule = (over: Record<string, unknown> = {}) => ({ source: 'woocommerce', event: 'checkout_abandoned', templateName: 'cart', delayMinutes: 15, ...over });
  const code = (input: unknown, wooCart: boolean) => {
    try {
      parseCommerceRuleInput(input, { wooCart });
      return null;
    } catch (err) {
      return (err as { code?: string }).code;
    }
  };
  it('needs the switch and at least 15 minutes', () => {
    expect(code(rule(), false)).toBe('event_invalid');
    expect(code(rule(), true)).toBeNull();
    expect(code(rule({ delayMinutes: 14 }), true)).toBe('delay_too_short');
    expect(code(rule({ delayMinutes: 'x' }), true)).toBe('delay_invalid');
  });
  it('leaves Shopify and the other events as they were', () => {
    for (const wooCart of [false, true]) {
      expect(code(rule({ source: 'shopify', delayMinutes: 0 }), wooCart)).toBeNull();
      expect(code(rule({ event: 'order_paid', delayMinutes: 0 }), wooCart)).toBeNull();
    }
  });
  it('is on only for exactly "true"', () => {
    expect([undefined, '', '1', 'TRUE', 'true '].map((v) => wooCartEnabled({ WOOCOMMERCE_CART_ENABLED: v }))).toEqual([false, false, false, false, false]);
    expect(wooCartEnabled({ WOOCOMMERCE_CART_ENABLED: 'true' })).toBe(true);
  });
});
