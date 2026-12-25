import { describe, expect, it } from 'vitest';
import type { PricingAutoDiscount } from './auto-discounts';
import { offerRules, offersFor, runningOffers } from './shop-offers';
import { moduleOf, parseShopContent, partIsOn, type ShopModules } from './shop-sections';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const rule = (patch: Partial<PricingAutoDiscount>): PricingAutoDiscount => ({
  id: 'rule-id', name: 'Secret name', kind: 'percent_off_over', minSubtotalMinor: 0, amountMinor: null, percentBps: 1000, buyQty: null, getQty: null, productIds: [], active: true, startsAt: null, endsAt: null, ...patch,
});
const product = { id: A, digital: false };
const kinds = (rules: PricingAutoDiscount[], p = product) => offersFor(offerRules(rules), p).map((o) => o.kind);

describe('the offers of a product', () => {
  it('are plain rules without the id, the name or the other products', () => {
    const start = new Date('2026-12-01T00:00:00Z');
    const offers = offersFor(offerRules([rule({ kind: 'buy_x_get_y', percentBps: null, buyQty: 2, getQty: 1, productIds: [A, B], startsAt: start })]), product);
    expect(offers).toEqual([{ kind: 'buy_x_get_y', minMinor: 0, amountMinor: null, percentBps: null, buyQty: 2, getQty: 1, startsAt: start.toISOString(), endsAt: null, some: true }]);
    expect(JSON.parse(JSON.stringify(offers))).toEqual(offers);
  });
  it('are those that can count for it', () => {
    const buy = (productIds: string[]) => rule({ kind: 'buy_x_get_y', productIds });
    expect(kinds([buy([B])])).toEqual([]);
    expect(kinds([buy([A])])).toEqual(['buy_x_get_y']);
    expect(kinds([buy([])])).toEqual(['buy_x_get_y']);
    expect(kinds([rule({ active: false })])).toEqual([]);
    expect(kinds([rule({ kind: 'free_shipping_over' }), rule({})])).toEqual(['percent_off_over', 'free_shipping_over']);
    expect(kinds([rule({ kind: 'free_shipping_over' })], { id: A, digital: true })).toEqual([]);
  });
  it('run from their start on and not at their end any more', () => {
    const offers = offersFor(offerRules([rule({ startsAt: new Date(1000), endsAt: new Date(2000) })]), product);
    expect([999, 1000, 1999, 2000].map((now) => runningOffers(offers, now).length)).toEqual([0, 1, 1, 0]);
  });
});

describe('the parts for offers and paying on delivery', () => {
  it('are off in every shop that did not switch them on', () => {
    for (const id of ['offers', 'cod'] as const) {
      expect(moduleOf(undefined, id).on).toBe(false);
      expect(partIsOn(id, undefined, undefined)).toBe(false);
      const on = { [id]: { on: true, settings: {}, items: [] } } as ShopModules;
      expect(partIsOn(id, on, undefined)).toBe(true);
      expect(partIsOn(id, on, { off: [id] })).toBe(false);
    }
  });
  it('keep up to three codes that the owner typed', () => {
    const save = (n: number, code = 'DIWALI10') => parseShopContent({ modules: { offers: { on: true, settings: {}, items: Array.from({ length: n }, () => ({ code, text: 'For you' })) } } });
    expect(moduleOf(save(3).modules, 'offers').items).toHaveLength(3);
    expect(() => save(4)).toThrow();
    expect(() => save(1, 'x'.repeat(31))).toThrow();
  });
});
