import { describe, expect, it } from 'vitest';
import { activeBody, canDeleteDiscount, discountRow, discountStatus, filterDiscounts, usageKey, type DiscountItem } from './discount-list';

const now = new Date('2026-12-15T00:00:00Z');
const d = (over: Partial<{ active: boolean; starts_at: string | null; ends_at: string | null }> = {}) =>
  ({ active: true, starts_at: null, ends_at: null, ...over });
const coupon = (over: Record<string, unknown> = {}): DiscountItem => ({
  type: 'coupon',
  item: { id: 'c1', code: 'SAVE10', kind: 'percent', value: 1000, min_subtotal_minor: 0, max_discount_minor: null, starts_at: null, ends_at: null,
    max_redemptions: 2, per_contact_limit: null, active: true, redemptions: 0, ...over },
});
const rule: DiscountItem = {
  type: 'rule',
  item: { id: 'r1', version: 3, name: 'Oils', product_id: null, product_name: null, category_id: 'cat', category_name: 'Oils', group_id: null,
    group_name: null, kind: 'percent', value: 500, combinable: true, active: true, starts_at: null, ends_at: null },
};

describe('discount list', () => {
  it('works out the status, ended and used up winning over paused', () => {
    expect(discountStatus(d(), 0, null, now)).toBe('active');
    expect(discountStatus(d({ active: false }), 0, null, now)).toBe('paused');
    expect(discountStatus(d({ starts_at: '2027-01-01T00:00:00Z' }), 0, null, now)).toBe('scheduled');
    expect(discountStatus(d({ active: false, ends_at: '2026-12-15T00:00:00Z' }), 0, null, now)).toBe('ended');
    expect(discountStatus(d(), 2, 2, now)).toBe('used_up');
  });

  it('counts uses and only offers delete for an unused rule', () => {
    const used = discountRow(rule, { [usageKey(rule)]: 4 }, now);
    expect(used.uses).toBe(4);
    expect(canDeleteDiscount(used)).toBe(false);
    expect(canDeleteDiscount(discountRow(rule, {}, now))).toBe(true);
    expect(canDeleteDiscount(discountRow(coupon(), {}, now))).toBe(false);
    expect(discountRow(coupon({ redemptions: 2 }), {}, now).status).toBe('used_up');
  });

  it('filters by name, type and status', () => {
    const rows = [discountRow(coupon(), {}, now), discountRow(rule, {}, now)];
    expect(filterDiscounts(rows, { search: 'save', type: '', status: '' }).map((r) => r.title)).toEqual(['SAVE10']);
    expect(filterDiscounts(rows, { search: '', type: 'rule', status: 'active' }).map((r) => r.title)).toEqual(['Oils']);
    expect(filterDiscounts(rows, { search: '', type: '', status: 'ended' })).toEqual([]);
  });

  it('keeps every saved field when pausing', () => {
    expect(activeBody(rule, false)).toEqual({ expected_version: 3, name: 'Oils', active: false, starts_at: null, ends_at: null,
      product_id: null, category_id: 'cat', group_id: null, kind: 'percent', value: 500, combinable: true });
    expect(activeBody(coupon(), false)).toMatchObject({ active: false, max_redemptions: 2 });
  });
});
