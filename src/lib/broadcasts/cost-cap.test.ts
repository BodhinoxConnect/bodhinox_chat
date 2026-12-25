import { describe, expect, it } from 'vitest';
import type { RateCard } from '@/lib/analytics/rate-card';
import { grantWithinCaps, priceUnits, type CapState } from './cost-cap';

const state = (over: Partial<CapState> = {}): CapState =>
  ({ campaignCap: null, campaignSpent: 0, monthCap: null, monthSpent: 0, unpricedAllowed: false, ...over });
const priced = (n: number, units: number | null = 100) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, units, claimed: false }));

describe('grantWithinCaps', () => {
  it('grants everyone and claims each price without a cap', () => {
    expect(grantWithinCaps(state(), priced(3))).toEqual({ granted: 3, unpriced: 0, hit: null,
      claims: [{ id: 'r0', units: 100 }, { id: 'r1', units: 100 }, { id: 'r2', units: 100 }] });
  });

  it('allows exactly the cap and refuses the next person', () => {
    expect(grantWithinCaps(state({ campaignCap: 500, campaignSpent: 300 }), priced(2))).toMatchObject({ granted: 2, hit: null });
    const over = grantWithinCaps(state({ campaignCap: 500, campaignSpent: 300 }), priced(5));
    expect(over).toMatchObject({ granted: 2, hit: 'campaign' });
    expect(over.claims).toHaveLength(2);
  });

  it('stops at the monthly limit when the campaign still has room, and names the campaign cap when both are passed', () => {
    expect(grantWithinCaps(state({ campaignCap: 1000, monthCap: 200, monthSpent: 100 }), priced(3))).toMatchObject({ granted: 1, hit: 'month' });
    expect(grantWithinCaps(state({ campaignCap: 100, monthCap: 100 }), priced(3))).toMatchObject({ granted: 1, hit: 'campaign' });
  });

  it('lets people already counted through free, also at the cap', () => {
    const items = [{ id: 'a', units: 100, claimed: true }, { id: 'b', units: null, claimed: true }, { id: 'c', units: 100, claimed: false }];
    expect(grantWithinCaps(state({ campaignCap: 100, campaignSpent: 100 }), items)).toEqual({ granted: 2, claims: [], unpriced: 0, hit: 'campaign' });
  });

  it('stops at a person without a price while a cap is active', () => {
    const items = [{ id: 'a', units: 100, claimed: false }, { id: 'b', units: null, claimed: false }, { id: 'c', units: 100, claimed: false }];
    for (const cap of [{ campaignCap: 1000 }, { monthCap: 1000 }])
      expect(grantWithinCaps(state(cap), items)).toEqual({ granted: 1, claims: [{ id: 'a', units: 100 }], unpriced: 0, hit: 'unpriced' });
  });

  it('counts a person without a price as unpriced when allowed, or when there is no cap', () => {
    for (const s of [state(), state({ campaignCap: 1000, unpricedAllowed: true })])
      expect(grantWithinCaps(s, priced(2, null))).toEqual({ granted: 2, unpriced: 2, hit: null, claims: [{ id: 'r0', units: 0 }, { id: 'r1', units: 0 }] });
  });

  it('adds fractional prices without drift', () => {
    const units = Math.round(86.31 * 1e4);
    const cap = units * 10_000;
    const items = priced(10_001, units);
    const result = grantWithinCaps(state({ campaignCap: cap }), items);
    expect(result).toMatchObject({ granted: 10_000, hit: 'campaign' });
    expect(result.claims.reduce((n, c) => n + c.units, 0)).toBe(cap);
  });
});

describe('priceUnits', () => {
  const card = (category: RateCard['category'], countryCode: string, priceMinor: number, currency = 'INR'): RateCard => ({ category, countryCode, currency, priceMinor });
  const cards = [card('marketing', 'IN', 1, 'USD'), card('marketing', 'IN', 86.31), card('utility', 'IN', 11.5), card('authentication', 'IN', 12), card('marketing', 'US', 200)];

  it('finds the INR price of the category and country', () => {
    expect(priceUnits(cards, 'Marketing', '919876543210')).toBe(863_100);
    expect(priceUnits(cards, 'Utility', '+919876543210')).toBe(115_000);
    expect(priceUnits(cards, 'AUTHENTICATION', '919876543210')).toBe(120_000);
    expect(priceUnits(cards, null, '919876543210')).toBe(863_100);
  });

  it('is null, never 0, without a price', () => {
    expect(priceUnits(cards, 'Marketing', '971501234567')).toBeNull();
    expect(priceUnits(cards, 'Marketing', 'US.13491208655302741918')).toBeNull();
    expect(priceUnits(cards, 'Marketing', '')).toBeNull();
    expect(priceUnits([], 'Marketing', '919876543210')).toBeNull();
    expect(priceUnits([card('marketing', 'IN', 1, 'USD')], 'Marketing', '919876543210')).toBeNull();
  });
});
