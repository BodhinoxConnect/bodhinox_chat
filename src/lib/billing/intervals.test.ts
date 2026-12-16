import { describe, expect, it } from 'vitest';
import { addonPeriodMinor, INTERVALS, isBillingInterval, savePercent } from './intervals';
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

describe('addonPeriodMinor', () => {
  const seat = { kind: 'extra_seats', amountMinor: 49_900 };
  it('multiplies the monthly price by the months unless a period price is set; no interval is monthly', () => {
    expect(addonPeriodMinor(seat, null)).toBe(49_900);
    expect(addonPeriodMinor(seat, 'month')).toBe(49_900);
    expect(addonPeriodMinor(seat, 'quarter')).toBe(149_700);
    expect(addonPeriodMinor(seat, 'year')).toBe(598_800);
    expect(addonPeriodMinor({ ...seat, amountMinorQuarter: 134_700, amountMinorYear: 479_000 }, 'quarter')).toBe(134_700);
    expect(addonPeriodMinor({ ...seat, amountMinorQuarter: 134_700, amountMinorYear: 479_000 }, 'year')).toBe(479_000);
    expect(addonPeriodMinor({ ...seat, amountMinorYear: 479_000 }, 'quarter')).toBe(149_700);
  });
  it('keeps an AI message pack at its one-time price', () => {
    expect(addonPeriodMinor({ kind: 'ai_messages', amountMinor: 49_900, amountMinorYear: 1 }, 'year')).toBe(49_900);
  });
});
