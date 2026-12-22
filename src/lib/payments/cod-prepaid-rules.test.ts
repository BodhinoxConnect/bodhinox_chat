import { describe, expect, it } from 'vitest';
import { codPrepaidReference, computeCodPrepaidOffer } from './cod-prepaid-rules';

describe('computeCodPrepaidOffer', () => {
  it('takes the percentage off, rounded down to the smallest unit', () => {
    expect(computeCodPrepaidOffer(100_000, 500)).toEqual({ discountMinor: 5_000, amountMinor: 95_000 });
    expect(computeCodPrepaidOffer(9_999, 333)).toEqual({ discountMinor: 332, amountMinor: 9_667 });
  });
  it('never asks for less than a payment link takes', () => {
    expect(computeCodPrepaidOffer(150, 5_000)).toEqual({ discountMinor: 50, amountMinor: 100 });
    for (const due of [100, 99, 1, 0, -500]) expect(computeCodPrepaidOffer(due, 5_000)).toBeNull();
  });
  it('makes no offer without a real discount or with a setting out of range', () => {
    expect(computeCodPrepaidOffer(1_000, 1)).toBeNull();
    for (const bps of [0, -1, 5_001, 2.5, NaN]) expect(computeCodPrepaidOffer(100_000, bps)).toBeNull();
    for (const due of [1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(computeCodPrepaidOffer(due, 500)).toBeNull();
  });
  it('stays exact for very large amounts', () => {
    const due = Number.MAX_SAFE_INTEGER;
    const offer = computeCodPrepaidOffer(due, 5_000)!;
    expect(offer.discountMinor + offer.amountMinor).toBe(due);
    expect(offer.discountMinor).toBe(4_503_599_627_370_495);
  });
});

describe('codPrepaidReference', () => {
  it('is one stable reference per order, in the shape the table and the payment webhook accept', () => {
    const [a, b] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    expect(codPrepaidReference(a)).toMatch(/^co_[A-Za-z0-9_-]{32}$/);
    expect(codPrepaidReference(a)).toBe(codPrepaidReference(a));
    expect(codPrepaidReference(a)).not.toBe(codPrepaidReference(b));
  });
});
