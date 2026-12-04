import { describe, expect, it } from 'vitest';
import { INTERVALS, isBillingInterval, savePercent } from './intervals';
import { parsePlanPrice } from './prices';

describe('billing intervals', () => {
  it('accepts month, quarter and year only, shortest first', () => {
    expect(INTERVALS).toEqual(['month', 'quarter', 'year']);
    for (const v of INTERVALS) expect(isBillingInterval(v)).toBe(true);
    for (const v of ['week', 'Quarter', '', null, 3, 'toString']) expect(isBillingInterval(v)).toBe(false);
  });

  it('accepts a quarterly price from the admin PUT and BILLING_PLAN_PRICES', () => {
    expect(parsePlanPrice({ plan: 'pro', interval: 'quarter', amount_minor: 449700, provider_plan_id: 'plan_Q1' }))
      .toMatchObject({ interval: 'quarter', amountMinor: 449700 });
    expect(() => parsePlanPrice({ plan: 'pro', interval: 'week', amount_minor: 1, provider_plan_id: 'plan_Q1' })).toThrow(/interval/);
  });

  it('computes "save N%" against twelve or three monthly payments, never a negative or a missing comparison', () => {
    expect(savePercent(99_900 * 10, 'year', 99_900)).toBe(17); // two months free
    expect(savePercent(269_700, 'quarter', 99_900)).toBe(10);
    expect(savePercent(299_700, 'quarter', 99_900)).toBeNull(); // no saving
    expect(savePercent(320_000, 'quarter', 99_900)).toBeNull(); // dearer
    expect(savePercent(99_900, 'month', 99_900)).toBeNull();
    expect(savePercent(1_000_000, 'year', null)).toBeNull();
    expect(savePercent(1_000_000, 'year', 0)).toBeNull();
  });
});
