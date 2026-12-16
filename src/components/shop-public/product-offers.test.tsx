import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ShopOffer } from '@/lib/commerce/shop-offers';
import type { ShopModule } from '@/lib/commerce/shop-sections';
import en from '../../../messages/en.json';
import { CodLine, ProductOffers } from './product-offers';
import type { ShopT } from './shop-link';

const told = { t: createTranslator({ locale: 'en', messages: en, namespace: 'ShopPublic' }) as unknown as ShopT, locale: 'en', money: (minor: number) => `₹${minor / 100}` };
const offer = (patch: Partial<ShopOffer>): ShopOffer => ({ kind: 'percent_off_over', minMinor: 0, amountMinor: null, percentBps: null, buyQty: null, getQty: null, startsAt: null, endsAt: null, ...patch });
const draw = (offers: ShopOffer[], items: ShopModule['items'] = [], preview = false) => renderToStaticMarkup(<ProductOffers {...told} module={{ on: true, settings: {}, items }} offers={offers} preview={preview} />);
const cod = (available: boolean, feeMinor: number, offers: ShopOffer[] = [], taxIncluded = true) => renderToStaticMarkup(<CodLine {...told} cod={{ available, feeMinor }} offers={offers} taxIncluded={taxIncluded} />);

describe('the offers on the product page', () => {
  it('are told as rules', () => {
    const said: [Partial<ShopOffer>, string][] = [
      [{ percentBps: 1250, minMinor: 99900 }, '12.5% off on orders of ₹999 or more'],
      [{ kind: 'amount_off_over', amountMinor: 10000 }, '₹100 off your order'],
      [{ kind: 'free_shipping_over', minMinor: 50000 }, 'Free delivery on orders of ₹500 or more'],
      [{ kind: 'buy_x_get_y', buyQty: 2, getQty: 1 }, 'Buy 2, get 1 free<'],
      [{ kind: 'buy_x_get_y', buyQty: 2, getQty: 1, some: true }, 'Buy 2, get 1 free, with this and other chosen products<'],
      [{ kind: 'prepaid', percentBps: 500 }, '5% off when you pay online'],
    ];
    for (const [patch, words] of said) expect(draw([offer(patch)])).toContain(words);
  });
  it('say that only the largest counts when there are several', () => {
    expect(draw([offer({ percentBps: 1000 })])).not.toContain('you get the largest');
    expect(draw([offer({ percentBps: 1000 }), offer({ kind: 'amount_off_over', amountMinor: 100 })])).toContain('you get the largest');
  });
  it('say the same of several for paying online', () => {
    const two = [offer({ kind: 'prepaid', percentBps: 500 }), offer({ kind: 'prepaid', percentBps: 1000, minMinor: 100000 })], words = 'Of the discounts for paying online, you get the largest.';
    expect(draw(two)).toContain(words);
    expect(cod(true, 0, two)).toContain(words);
    expect(draw(two.slice(1))).not.toContain(words);
    expect(cod(true, 0, two.slice(1))).not.toContain(words);
  });
  it('have the codes the owner typed, as plain text', () => {
    const html = draw([], [{ code: '<b>TEN', text: 'On your first order' }, { code: null, text: 'No code' }]);
    expect(html).toContain('&lt;b&gt;TEN');
    expect(html).toContain('On your first order');
    expect(html).not.toContain('No code');
  });
  it('say before the codes what comes off by itself, as a code has to be typed', () => {
    const html = draw([offer({ percentBps: 1000 })], [{ code: 'TEN' }]);
    expect(html.indexOf('by itself')).toBeGreaterThan(0);
    expect(html.indexOf('by itself')).toBeLessThan(html.indexOf('TEN'));
  });
  it('are nothing without an offer, but for a line in the builder', () => {
    expect(draw([])).toBe('');
    expect(draw([], [], true)).toContain('buyers see nothing');
  });
});

describe('paying on delivery', () => {
  it('says what it costs and what paying online saves', () => {
    const html = cod(true, 4900, [offer({ kind: 'prepaid', percentBps: 500 }), offer({ percentBps: 1000 })]);
    for (const words of ['Cash on delivery available', '₹49 extra for cash on delivery<', 'Pay online and save 5%']) expect(html).toContain(words);
    expect(html).not.toContain('10%');
    expect(cod(true, 4900, [], false)).toContain('plus tax');
    expect(cod(true, 0)).not.toContain('extra');
  });
  it('says only that it is not there when it is not', () => {
    const html = cod(false, 4900, [offer({ kind: 'prepaid', percentBps: 500 })]);
    expect(html).toContain('Cash on delivery not available');
    expect(html).not.toContain('₹');
    expect(html).not.toContain('Pay online');
  });
});
