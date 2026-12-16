import { describe, expect, it } from 'vitest';
import { percentOff, priceText } from './price-text';

describe('percentOff', () => {
  it('is a whole percent, and 100 only for something that is free', () => {
    expect([percentOff(8000, 10000), percentOff(10, 10000), percentOff(0, 10000), percentOff(10000, 10000), percentOff(10000, null)]).toEqual([20, 99, 100, 0, 0]);
  });
});

describe('priceText', () => {
  it('is the usual price until the shop wants the letters too', () => {
    expect(priceText(49900, 'INR', 'en')).toBe('₹499.00');
    expect(priceText(49900, 'inr', 'en', true)).toBe('₹499.00\u00a0INR');
  });
  it('never writes the letters twice, and nothing without a currency', () => {
    expect(priceText(100, 'CHF', 'en', true).match(/CHF/g)).toHaveLength(1);
    expect(priceText(100, null, 'en', true)).toBe('');
  });
});
