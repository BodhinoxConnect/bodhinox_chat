import { afterEach, describe, expect, it, vi } from 'vitest';

import { MoneyError } from '@/lib/commerce/money';
import {
  canonicalAmount, canonicalInputText, isTypedAmount, majorInputText, moneyInputExample, moneyInputText, parseMajorInput, parseMoneyInput, stepMoneyInput,
} from './money-input';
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

describe('the - and + buttons of an amount field', () => {
  it('count in whole units of any currency, and never go below nothing', () => {
    expect(stepMoneyInput('', 100, 'INR')).toBe('100');
    expect(stepMoneyInput('.', 5, 'USD')).toBe('5');
    expect(stepMoneyInput('12.5', 5, 'USD')).toBe('17.50');
    expect(stepMoneyInput('300', -100, 'INR')).toBe('200');
    expect(stepMoneyInput('50', -100, 'INR')).toBe('');
    expect(stepMoneyInput('', -5, 'USD')).toBe('');
    expect(stepMoneyInput('1,500', 100, 'JPY')).toBe('1600');
    expect(stepMoneyInput('1.255', 5, 'KWD')).toBe('6.255');
    expect(stepMoneyInput('12.5', 5, null)).toBe('17.5');
    expect(stepMoneyInput('95', 5, null)).toBe('100');
  });

  it('read and write the decimal comma where the region uses it', () => {
    choose('de-DE');
    expect(stepMoneyInput('12,50', 5, 'EUR')).toBe('17,50');
    expect(stepMoneyInput('1.500', 100, 'JPY')).toBe('1600');
    expect(stepMoneyInput('1,255', 5, 'KWD')).toBe('6,255');
    expect(stepMoneyInput('12,5', 5, null)).toBe('17,5');
    expect(canonicalInputText('1234.5', 'EUR')).toBe('1234,50');
  });

  it('know an amount above zero, with or without the currency', () => {
    for (const currency of ['INR', 'JPY', 'KWD', null]) {
      expect(isTypedAmount('500', currency)).toBe(true);
      for (const text of ['', '.', '0', '1.2.3']) expect(isTypedAmount(text, currency)).toBe(false);
    }
    expect(isTypedAmount('12.5', 'JPY')).toBe(false);
  });
});

describe('a number of no single currency', () => {
  it('reads what it writes, and refuses unclear text', () => {
    for (const region of ['en-IN', 'de-DE']) {
      choose(region);
      for (const value of [0, 0.8, 12.5, 200, 1500.125]) expect(parseMajorInput(majorInputText(value))).toBe(value);
      expect(parseMajorInput('12,50')).toBe(12.5);
      for (const text of ['', 'abc', '-5', '1.2.3']) expect(parseMajorInput(text)).toBeNaN();
      off();
    }
    choose('de-DE');
    expect(majorInputText(12.5)).toBe('12,5');
    expect(majorInputText(900_000_000_000)).toBe('900000000000');
    for (const value of [999_999_999_999, Infinity, NaN]) expect(majorInputText(value)).toBe('');
    // Could be 1234 or 1.234.
    expect(parseMajorInput('1.234')).toBeNaN();
  });
});
