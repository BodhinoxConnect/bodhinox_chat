import { afterEach, describe, expect, it, vi } from 'vitest';

import { MoneyError } from '@/lib/commerce/money';
import { canonicalAmount, moneyInputExample, moneyInputText, parseMoneyInput } from './money-input';
import { enableRegionFormats, REGION_COOKIE } from './region';

let off = () => {};
const choose = (region: string) => {
  vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=${region}` });
  off = enableRegionFormats();
};
afterEach(() => { off(); off = () => {}; vi.unstubAllGlobals(); });

describe('amounts typed on a screen', () => {
  it('follow the active region', () => {
    choose('de-DE');
    expect(parseMoneyInput('500,00', 'EUR')).toBe(50000);
    expect(moneyInputText(123450, 'EUR')).toBe('1234,50');
    expect(canonicalAmount('1.234,50', 'EUR')).toBe('1234.50');
    expect(() => canonicalAmount('1,234', 'EUR')).toThrow(MoneyError);
    expect(moneyInputExample('EUR')).toBe('1234,50');
    expect(moneyInputExample('JPY')).toBe('1234');
    expect(moneyInputExample('KWD')).toBe('1234,500');
  });

  it('use dot decimals with no region, as while REGION_FORMAT_ENABLED is off', () => {
    choose('de-DE');
    off();
    expect(() => parseMoneyInput('500,00', 'EUR')).toThrow(MoneyError);
    expect(parseMoneyInput('500.00', 'EUR')).toBe(50000);
    expect(moneyInputText(123450, 'EUR')).toBe('1234.50');
    expect(canonicalAmount('₹ 1,234.5', 'INR')).toBe('1234.50');
    expect(moneyInputExample('INR')).toBe('1234.50');
  });

  it('give an example that reads back in every kind of currency', () => {
    for (const region of ['en-IN', 'fr-FR']) {
      choose(region);
      for (const currency of ['INR', 'JPY', 'KWD', 'CLF']) expect(canonicalAmount(moneyInputExample(currency), currency)).toMatch(/^1234(\.50*)?$/);
      off();
    }
  });
});
