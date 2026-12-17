import { describe, expect, it } from 'vitest';
import { abandonedCartIntentKey } from './cart-followup-jobs';
import { cartStepDueAt, cartStepJobKey } from './cart-followups';
import { cartReminderSeriesEnabled, CART_SERIES_LIMITS } from './cart-series-config';
import { COUPON_CODE, randomCouponCode } from './coupons';
import { parseCartSeries } from './marketing-settings';
import { StoreError } from './store-settings';
import { STOREFRONT_TTL } from './storefront';

const first = { delay_minutes: null, template_name: 'cart_one', language: 'en', coupon: null };
const later = { delay_minutes: 1440, template_name: 'cart_two', language: 'en', coupon: { percent_bps: 1000, hours: 48 } };
const refused = (body: unknown) => {
  try {
    parseCartSeries(body);
  } catch (error) {
    if (error instanceof StoreError) return [error.code, error.detail?.field];
    throw error;
  }
  return null;
};

describe('abandoned cart series rules', () => {
  it('is on only for exactly "true"', () => {
    expect(cartReminderSeriesEnabled({ CART_REMINDER_SERIES_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'on', 'false']) expect(cartReminderSeriesEnabled({ CART_REMINDER_SERIES_ENABLED: value })).toBe(false);
  });

  it('accepts 1 to 3 steps, or null to go back to one reminder', () => {
    expect(parseCartSeries({ steps: null })).toBeNull();
    expect(parseCartSeries({ steps: [first] })).toEqual([first]);
    expect(parseCartSeries({ steps: [first, later, { ...later, template_name: ' cart_three ', extra: 1 }] }))
      .toEqual([first, later, { ...later, template_name: 'cart_three' }]);
  });

  it('refuses anything else and names the field', () => {
    for (const body of [null, [], 'x', {}, { steps: [] }, { steps: {} }, { steps: [first, later, later, later] }]) expect(refused(body)).toEqual(['invalid', 'steps']);
    expect(refused({ steps: ['x'] })).toEqual(['invalid', 'steps.0']);
    expect(refused({ steps: [{ ...first, delay_minutes: 60 }] })).toEqual(['invalid', 'steps.0.delay_minutes']);
    for (const delay_minutes of [null, undefined, 59, 4321, 60.5, '60']) expect(refused({ steps: [first, { ...later, delay_minutes }] })).toEqual(['invalid', 'steps.1.delay_minutes']);
    for (const template_name of ['', ' ', 5, 'x'.repeat(513)]) expect(refused({ steps: [{ ...first, template_name }] })).toEqual(['invalid', 'steps.0.template_name']);
    for (const language of ['', 'e', 'x'.repeat(16), null]) expect(refused({ steps: [{ ...first, language }] })).toEqual(['invalid', 'steps.0.language']);
    for (const coupon of [undefined, 10, []]) expect(refused({ steps: [{ ...first, coupon }] })).toEqual(['invalid', 'steps.0.coupon']);
    for (const percent_bps of [99, 10001, 150.5, '1000']) expect(refused({ steps: [{ ...first, coupon: { percent_bps, hours: 24 } }] })).toEqual(['invalid', 'steps.0.coupon.percent_bps']);
    for (const hours of [0, 169, 1.5, null]) expect(refused({ steps: [{ ...first, coupon: { percent_bps: 1000, hours } }] })).toEqual(['invalid', 'steps.0.coupon.hours']);
  });

  it('draws random codes customers can type, all different', () => {
    const codes = Array.from({ length: 1000 }, randomCouponCode);
    for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    expect(codes.every((code) => COUPON_CODE.test(code))).toBe(true);
    expect(new Set(codes).size).toBe(1000);
  });

  it('keeps the keys of the one reminder for step 1 and gives each later step its own', () => {
    expect([1, 2, 3].map((step) => cartStepJobKey('s', step))).toEqual(['abandon:s', 'abandon:s:2', 'abandon:s:3']);
    expect(abandonedCartIntentKey('s')).toBe('session:s:abandoned_cart');
    expect([1, 2, 3].map((step) => abandonedCartIntentKey('s', step))).toEqual(['session:s:abandoned_cart', 'session:s:abandoned_cart:2', 'session:s:abandoned_cart:3']);
  });

  it('counts the wait from the send, and never keeps a link longer than a session may live', () => {
    expect(cartStepDueAt(new Date('2027-01-01T00:00:00Z'), 90)).toEqual(new Date('2027-01-01T01:30:00Z'));
    expect(CART_SERIES_LIMITS.sessionMaxHours).toBe(STOREFRONT_TTL.maxHours);
  });
});
