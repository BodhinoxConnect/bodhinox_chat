import { describe, expect, it } from 'vitest';
import { allowedActions, closedUnpaid, nextStep } from './order-state';
import { cartReference, shopifyCartUrl, type CartLine } from './shopify-cart-link';

const id = '3f2a9c1b-1111-4222-8333-444455556666';
const shop = 'demo.myshopify.com';
const line = (variantId: string, quantity: number): CartLine => ({ itemId: id, name: 'Tea', variantId, quantity });

describe('shopifyCartUrl', () => {
  it('names each product once, with our order id as an encoded cart attribute', () => {
    expect(shopifyCartUrl(shop, [line('41', 2), line('42', 1), line('41', 3)], id)).toBe(`https://${shop}/cart/41:5,42:1?attributes%5Bbodhinox_order%5D=${id}`);
  });

  it('refuses anything that is not a store, a variant number, a whole quantity or an order id', () => {
    for (const [s, l, o] of [['evil.example', [line('41', 1)], id], [shop, [line('41/../x', 1)], id], [shop, [line('41', 0)], id], [shop, [line('41', 1.5)], id], [shop, [], id], [shop, [line('41', 1)], 'x&y=1']] as const)
      expect(() => shopifyCartUrl(s, l, o)).toThrow('Invalid Shopify cart');
  });

  it('gives no link that is too long', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => line(String(40_000_000_000_000 + i), 1));
    expect(shopifyCartUrl(shop, lines(100), id)).toContain('/cart/');
    expect(shopifyCartUrl(shop, lines(200), id)).toBeNull();
  });
});

it('cartReference reads only an order id under our name', () => {
  expect(cartReference({ note_attributes: [{ name: 'x', value: '1' }, { name: 'bodhinox_order', value: id.toUpperCase() }] })).toBe(id);
  for (const note_attributes of [undefined, {}, [null, 'x'], [{ name: 'bodhinox_order', value: 5 }], [{ name: 'bodhinox_order', value: `${id};` }], [{ name: 'other', value: id }]])
    expect(cartReference({ note_attributes })).toBeNull();
});

it('a cart finished in the store waits for nothing here', () => {
  const cart = { status: 'new' as const, source: 'whatsapp', payment_method: 'online', priced_at: null, paid_at: null, total_minor: 100, conversation_id: id };
  expect(nextStep(cart)).toBe('confirm');
  const finished = { ...cart, finished_at: '2026-12-26T00:00:00.000Z' };
  expect(nextStep(finished)).toBeNull();
  expect(allowedActions(finished, { canAct: true, canAdmin: true })).toEqual([]);
  expect(closedUnpaid(finished)).toBe(true);
  // Money that did arrive here is still handled here.
  expect(closedUnpaid({ ...finished, paid_at: '2026-12-26T00:00:00.000Z' })).toBe(false);
});
