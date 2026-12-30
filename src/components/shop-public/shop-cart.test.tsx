import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, replace() {} }) }));

import { DesignExtrasProvider, type DesignExtras } from './design-context';
import { AccountSignIn } from './account-sign-in';
import { ShopCart } from './shop-cart';
import { shopErrorKey } from './shop-post';

// "Buy now" has its one line from the start, so the server draws the page itself.
const draw = (coupon?: DesignExtras['coupon']) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}>
    <DesignExtrasProvider coupon={coupon}>
      <ShopCart buy="11111111-1111-4111-8111-111111111111" shop={{ handle: 'demo', name: 'Demo', checkoutOpen: true, ordering: { otp: true, whatsapp: false }, pricesIncludeTax: true }} />
    </DesignExtrasProvider>
  </NextIntlClientProvider>);

describe('the name of the cart', () => {
  it('is not that of "Buy now", which has one product', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}>
        <DesignExtrasProvider cart={{ title: 'My bag', itemCount: 'show' }}>
          <ShopCart buy="11111111-1111-4111-8111-111111111111" shop={{ handle: 'demo', name: 'Demo', checkoutOpen: true, ordering: { otp: true, whatsapp: false }, pricesIncludeTax: true }} />
        </DesignExtrasProvider>
      </NextIntlClientProvider>);
    expect(html).not.toContain('My bag');
    expect(html).toMatch(/<h1[^>]*>Buy now<\/h1>/);
  });
});

describe('the discount code box of the cart', () => {
  it('is open as it always was, or closed under its name, or not there', () => {
    expect(draw()).toContain('<label for="cart-coupon" class="text-xs opacity-70">Coupon code</label>');
    expect(draw()).not.toContain('<details');
    const closed = draw('closed');
    expect(closed).toMatch(/<details class="[^"]*"><summary[^>]*>Coupon code/);
    expect(closed).toContain('<label for="cart-coupon" class="sr-only">Coupon code</label>');
    expect(draw('hidden')).not.toContain('cart-coupon');
  });
  it('leaves the rest of the cart as it is', () => {
    for (const coupon of [undefined, 'closed', 'hidden'] as const) for (const id of ['cart-pincode', 'shop-phone']) expect(draw(coupon)).toContain(`id="${id}"`);
  });
});

describe('codes by SMS (v2.3-c)', () => {
  const t = en.ShopPublic;
  const page = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: t }}>{node}</NextIntlClientProvider>);
  const cart = (otpBySms?: true, otpByBoth?: true) => page(
    <ShopCart buy="11111111-1111-4111-8111-111111111111" shop={{ handle: 'demo', name: 'Demo', checkoutOpen: true, ordering: { otp: true, whatsapp: false, otpBySms, otpByBoth }, pricesIncludeTax: true }} />);
  it('are named in the cart and at the sign-in, and only there where the shop uses them', () => {
    for (const [html, words] of [[cart(true), [t.otpHeadingSms, t.phoneLabelSms, t.sendCodeSms]], [cart(), [t.otpHeading, t.phoneLabel, t.sendCode]],
      [page(<AccountSignIn handle="demo" available otpBySms />), [t.account.signInIntroSms, t.phoneLabelSms, t.sendCodeSms]],
      [page(<AccountSignIn handle="demo" available />), [t.account.signInIntro, t.phoneLabel, t.sendCode]]] as const) for (const word of words) expect(html).toContain(word);
    expect(cart(true)).not.toContain('WhatsApp');
    expect(cart()).not.toContain('SMS');
  });
  it('name neither way while the number decides it: by SMS in India, on WhatsApp elsewhere', () => {
    for (const [html, words] of [[cart(true, true), [t.otpHeadingAny, t.phoneLabelAny, t.sendCodeAny]],
      [page(<AccountSignIn handle="demo" available otpBySms otpByBoth />), [t.account.signInIntroAny, t.phoneLabelAny, t.sendCodeAny]]] as const) for (const word of words) expect(html).toContain(word);
    expect(cart(true, true)).not.toMatch(/WhatsApp|SMS|Indian/);
    expect(['invalid_phone', 'otp_unavailable', 'send_failed', 'too_many'].map((code) => shopErrorKey(code, true, true)))
      .toEqual(['errors.invalid_phone', 'errors.otp_unavailable_any', 'errors.send_failed_any', 'errors.too_many']);
  });
  it('have their own words for a number outside India and a code that did not go out', () => {
    for (const code of ['invalid_phone', 'otp_unavailable', 'send_failed']) {
      expect(shopErrorKey(code, true)).toBe(`errors.${code}_sms`);
      expect(t.errors).toHaveProperty(`${code}_sms`);
      expect(shopErrorKey(code)).toBe(`errors.${code}`);
    }
    expect(shopErrorKey('too_many', true)).toBe('errors.too_many');
    // The day's limit: never "wait a few minutes".
    expect([shopErrorKey('otp_day_limit', true), t.errors.otp_day_limit]).toEqual(['errors.otp_day_limit', expect.stringContaining('24 hours')]);
    expect(shopErrorKey('odd', true)).toBe('errors.generic');
  });
});
