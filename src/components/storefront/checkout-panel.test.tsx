import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import type { Quote, StorefrontView } from './api';
import { CheckoutPanel, type CheckoutSession } from './checkout-panel';

const en = JSON.parse(readFileSync(`${process.cwd()}/messages/en.json`, 'utf8')) as { Storefront: Record<string, unknown> };
const S = en.Storefront as Record<string, string>;
const noop = () => {};

const quote = (extra: Partial<Quote>): Quote => ({
  currency: 'INR', lines: [{ variantId: 'v1', productName: 'Sample', optionValues: {}, qty: 1 }], subtotalMinor: 0, discountMinor: 0,
  autoDiscountMinor: 0, autoDiscounts: [], couponCode: null, shipping: { name: 'India', feeMinor: 0 }, shippingMinor: 0, taxMinor: 0,
  taxInclusive: true, totalMinor: 0, payableMinor: 0, storeCreditMinor: 0, pointsRedeemed: 0, pointsValueMinor: 0, codFeeMinor: 0,
  prepaidSavingMinor: 0, digitalOnly: false, deliveryMethod: 'ship', preorderShipDate: null, codAvailable: true, ...extra,
} as unknown as Quote);

const view = (q: Quote, extra: Partial<StorefrontView> = {}): StorefrontView => ({
  store: { title: null, businessName: 'Shop', currency: 'INR', pricesIncludeTax: true, checkoutEnabled: true, codEnabled: false, codFeeMinor: 0, onlineAvailable: false },
  purpose: 'order', paymentMethod: 'online',
  delivery: { method: 'ship', methods: ['ship'], pickupAddress: null, pickupInstructions: null, localFeeMinor: 0 },
  version: 1, expiresAt: '2027-01-01T00:00:00.000Z', open: true, cartLocked: false, cart: [{ variantId: 'v1', qty: 1 }],
  address: null, couponCode: null, wallet: null, extras: null, repeat: null, wishlist: [], products: [], productsNext: null,
  categories: [], quote: { ok: true, quote: q }, order: null, ...extra,
} as unknown as StorefrontView);

const render = (v: StorefrontView) => {
  const session = {
    token: 't', view: v, busy: false, error: null, run: noop, setQty: noop, address: {}, setAddress: noop, coupon: '', setCoupon: noop,
    extrasDraft: {}, setExtrasDraft: noop, justPlacedRef: { current: false }, load: noop, setView: noop,
  } as unknown as CheckoutSession;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Storefront: en.Storefront }} onError={() => {}}>
      <CheckoutPanel session={session} variantInfo={new Map()} />
    </NextIntlClientProvider>,
  );
};
// The Place button is the last <button> of the summary.
const placeButton = (html: string) => [...html.matchAll(/<button[^>]*>.*?<\/button>/g)].map((m) => m[0]).at(-1) ?? '';

describe('checkout with nothing to pay (V1 batch B)', () => {
  it('lets a free order be placed in a shop with no Razorpay, without wallet tender', () => {
    const html = render(view(quote({ payableMinor: 0 })));
    const button = placeButton(html);
    expect(button).toContain(S.placeNothingToPay);
    expect(button).not.toMatch(/\sdisabled(=|\s|>)/);
    expect(html).not.toContain(S.onlineUnavailable);
    expect(html).not.toContain(`>${S.paymentHeading}<`);
  });

  it('keeps a priced order blocked while online payment is unavailable', () => {
    const html = render(view(quote({ subtotalMinor: 20000, totalMinor: 20000, payableMinor: 20000 })));
    expect(placeButton(html)).toMatch(/\sdisabled(=|\s|>)/);
    expect(html).toContain(S.onlineUnavailable);
  });
});
