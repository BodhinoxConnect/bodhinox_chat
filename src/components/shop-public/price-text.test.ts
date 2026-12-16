import { describe, expect, it } from 'vitest';
import { priceText } from './price-text';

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
