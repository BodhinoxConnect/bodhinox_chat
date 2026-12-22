import { describe, expect, it } from 'vitest';
import {
  allocateLargestRemainder, currencyExponent, isCurrencyCode, minorFromDb, minorToDecimalString, MoneyError, mulDivHalfUp,
  parseAmountField, parseMoney, parseTypedMoney, roundHalfUp, typedMoneyText, usesCommaDecimal,
} from './money';
import { REGION_FORMATS } from '@/lib/format/region';

describe('money', () => {
  it('knows each currency exponent', () => {
    expect(currencyExponent('INR')).toBe(2);
    expect(currencyExponent('usd')).toBe(2);
    expect(currencyExponent('JPY')).toBe(0);
    expect(currencyExponent('KWD')).toBe(3);
    expect(() => currencyExponent('RUPEES')).toThrow(MoneyError);
    expect(isCurrencyCode('INR')).toBe(true);
    expect(isCurrencyCode('inr')).toBe(false);
  });

  it('turns minor units into an exact decimal string', () => {
    expect(minorToDecimalString(123450, 'INR')).toBe('1234.50');
    expect(minorToDecimalString(5, 'INR')).toBe('0.05');
    expect(minorToDecimalString(1500, 'JPY')).toBe('1500');
    expect(minorToDecimalString(1, 'KWD')).toBe('0.001');
    expect(minorToDecimalString(-250, 'USD')).toBe('-2.50');
    expect(() => minorToDecimalString(1.5, 'USD')).toThrow(MoneyError);
  });

  it('parses typed amounts into minor units without float error', () => {
    expect(parseMoney('1234.5', 'INR')).toBe(123450);
    expect(parseMoney('₹ 1,234.50', 'INR')).toBe(123450);
    expect(parseMoney('0.1', 'USD') + parseMoney('0.2', 'USD')).toBe(30);
    expect(parseMoney('19.99', 'USD')).toBe(1999);
    expect(parseMoney('1500', 'JPY')).toBe(1500);
    expect(parseMoney('1.234', 'KWD')).toBe(1234);
    expect(parseMoney(12, 'INR')).toBe(1200);
    expect(() => parseMoney('1.5', 'JPY')).toThrow(MoneyError);
    expect(() => parseMoney('1.999', 'USD')).toThrow(MoneyError);
    expect(() => parseMoney('-5', 'USD')).toThrow(MoneyError);
    expect(() => parseMoney('abc', 'USD')).toThrow(MoneyError);
    expect(() => parseMoney('1e5', 'USD')).toThrow(MoneyError);
    expect(() => parseMoney('99999999999999999', 'USD')).toThrow(MoneyError);
  });

  it('reads database bigints safely', () => {
    expect(minorFromDb(BigInt(123))).toBe(123);
    expect(minorFromDb(null)).toBeNull();
    expect(minorFromDb('42')).toBe(42);
    expect(() => minorFromDb(BigInt(2) ** BigInt(60))).toThrow(MoneyError);
  });
});

describe('pricing arithmetic', () => {
  it('rounds halves up, exactly', () => {
    expect(roundHalfUp(5, 10)).toBe(1);
    expect(roundHalfUp(4, 10)).toBe(0);
    expect(roundHalfUp(15, 10)).toBe(2);
    expect(roundHalfUp(0, 7)).toBe(0);
    // 18% of 999 paise = 179.82 -> 180; 5% of 10 = 0.5 -> 1.
    expect(mulDivHalfUp(999, 1800, 10000)).toBe(180);
    expect(mulDivHalfUp(10, 500, 10000)).toBe(1);
    // Inclusive: tax inside 1180 at 18% = 1180 - round(1180*10000/11800) = 180.
    expect(1180 - roundHalfUp(BigInt(1180) * BigInt(10000), 11800)).toBe(180);
    // No float loss near the safe-integer limit.
    expect(mulDivHalfUp(Number.MAX_SAFE_INTEGER, 10000, 10000)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('refuses negatives, fractions and a zero denominator', () => {
    expect(() => roundHalfUp(-1, 2)).toThrow(MoneyError);
    expect(() => roundHalfUp(1.5, 2)).toThrow(MoneyError);
    expect(() => roundHalfUp(1, 0)).toThrow(MoneyError);
    expect(() => mulDivHalfUp(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(MoneyError);
  });

  it('allocates by largest remainder so shares sum exactly, ties to the lower index', () => {
    expect(allocateLargestRemainder(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateLargestRemainder(10, [300, 700])).toEqual([3, 7]);
    expect(allocateLargestRemainder(1, [500, 500])).toEqual([1, 0]);
    expect(allocateLargestRemainder(0, [1, 2])).toEqual([0, 0]);
    expect(allocateLargestRemainder(7, [0, 5, 0])).toEqual([0, 7, 0]);
    const shares = allocateLargestRemainder(9999, [333, 1, 98765, 42]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(9999);
    expect(() => allocateLargestRemainder(5, [0, 0])).toThrow(MoneyError);
    expect(() => allocateLargestRemainder(5, [-1, 2])).toThrow(MoneyError);
  });
});

// [typed text, currency, minor units or 'refuse']
type Row = [string, string, number | 'refuse'];
const NBSP = '\u00a0', NARROW = '\u202f', THIN = '\u2009';

const DOT_ROWS: Row[] = [
  ['1234', 'INR', 123400], ['1234.5', 'INR', 123450], ['1234.50', 'INR', 123450], ['1,234.50', 'INR', 123450],
  ['1,23,456.78', 'INR', 12345678], ['12,34,567', 'INR', 123456700], ['1,234,567', 'USD', 123456700], ['1,00,00,000', 'INR', 1000000000],
  ['1,234', 'INR', 123400], ['₹ 1,234.50', 'INR', 123450], ['$19.99', 'USD', 1999], ['Rs 500', 'INR', 50000], ['500 INR', 'INR', 50000],
  ['1,234.50 €', 'EUR', 123450], ['12.', 'INR', 1200], ['0', 'INR', 0], ['0.05', 'INR', 5], [' 10 ', 'INR', 1000], ['1 234.50', 'INR', 123450],
  [`1${NBSP}234.50`, 'INR', 123450], ['1500', 'JPY', 1500], ['1.234', 'KWD', 1234], ['1,234', 'KWD', 1234000],
  ['500,00', 'INR', 'refuse'], ['1,5', 'INR', 'refuse'], ['12,34.5', 'INR', 'refuse'], ['1.2,3', 'INR', 'refuse'], ['0,500', 'INR', 'refuse'],
  ['1,2345', 'INR', 'refuse'], [',5', 'INR', 'refuse'], ['.5', 'INR', 'refuse'], ['1,,234', 'INR', 'refuse'], ['1,234,56', 'INR', 'refuse'],
  ['1.999', 'USD', 'refuse'], ['1.5', 'JPY', 'refuse'], ['-5', 'INR', 'refuse'], ['₹ -5', 'INR', 'refuse'], ['abc', 'INR', 'refuse'],
  ['1e5', 'INR', 'refuse'], ['', 'INR', 'refuse'], ['   ', 'INR', 'refuse'], ['1.234,50', 'INR', 'refuse'], ['1.2.3', 'INR', 'refuse'],
  ['12 abc', 'INR', 'refuse'], ['99999999999999999', 'INR', 'refuse'], ['500₹', 'INR', 50000], ['500 INR', 'inr', 50000],
  ['500 USD', 'INR', 'refuse'], ['20 $', 'INR', 'refuse'], ['500 INR INR', 'INR', 'refuse'], ['INR', 'INR', 'refuse'],
  ['1,0,000', 'INR', 'refuse'], ['100,00,000', 'INR', 'refuse'], ['1234,567.00', 'INR', 'refuse'], ['1,234 567', 'INR', 'refuse'],
];
const COMMA_ROWS: Row[] = [
  ['500,00', 'EUR', 50000], ['500', 'EUR', 50000], ['0,5', 'EUR', 50], ['12,', 'EUR', 1200], ['1234,5', 'EUR', 123450], ['1.234,50', 'EUR', 123450],
  ['1.234.567,89', 'EUR', 123456789], ['1 234,50', 'EUR', 123450], [`1${NBSP}234,50`, 'EUR', 123450], [`1${NARROW}234,50`, 'EUR', 123450],
  [`1${THIN}234,50`, 'EUR', 123450], ['1.234,50 €', 'EUR', 123450], ['€ 1.234,50', 'EUR', 123450], ['R$ 1.234,50', 'BRL', 123450],
  ['1.234,50 EUR', 'EUR', 123450], ['1.234', 'EUR', 123400], ['0', 'EUR', 0], ['1500', 'JPY', 1500], ['1.500', 'JPY', 1500],
  ['1,234', 'KWD', 1234], ['1.234,500', 'KWD', 1234500], ['1.234.567', 'KWD', 1234567000],
  ['1,234', 'EUR', 'refuse'], ['1,234.50', 'EUR', 'refuse'], ['1234.50', 'EUR', 'refuse'], ['1.5', 'EUR', 'refuse'], ['1,2,3', 'EUR', 'refuse'],
  ['1.23.456', 'EUR', 'refuse'], ['1 234.567,00', 'EUR', 'refuse'], ['1.234 567,00', 'EUR', 'refuse'], ['1234.567', 'EUR', 'refuse'],
  ['0.500', 'EUR', 'refuse'], ['1.234', 'KWD', 'refuse'], ['1.234', 'CLF', 'refuse'], ['500,00', 'JPY', 'refuse'], ['1,2345', 'KWD', 'refuse'], [',5', 'EUR', 'refuse'],
  ['-5,00', 'EUR', 'refuse'], ['5,00,000', 'EUR', 'refuse'], ['1  234', 'EUR', 'refuse'], ['abc', 'EUR', 'refuse'], ['', 'EUR', 'refuse'],
  ['1e5', 'EUR', 'refuse'], ['99999999999999999', 'EUR', 'refuse'], ['1.234,50 ₹', 'INR', 123450], ['1,500 KWD', 'KWD', 1500],
  ['1,5 KWD', 'EUR', 'refuse'], ['500 USD', 'EUR', 'refuse'], ['500 $', 'EUR', 'refuse'],
];
/** Each region's own way of writing 1234567.89, as the app shows it. */
const REGION_ROWS: [string, string, string, number][] = [
  ['de-DE', '1.234.567,89 €', 'EUR', 123456789], ['fr-FR', `1${NARROW}234${NARROW}567,89${NBSP}€`, 'EUR', 123456789],
  ['es-ES', '1.234.567,89 €', 'EUR', 123456789], ['pt-BR', `R$${NBSP}1.234.567,89`, 'BRL', 123456789],
  ['pt-PT', `1${NBSP}234${NBSP}567,89${NBSP}€`, 'EUR', 123456789], ['es-MX', '$1,234,567.89', 'MXN', 123456789],
  ['en-IN', '₹12,34,567.89', 'INR', 123456789], ['ko-KR', '₩1,234,568', 'KRW', 1234568],
];
const check = (region: string | null, [text, currency, expected]: Row) => {
  if (expected === 'refuse') expect(() => parseTypedMoney(text, currency, region)).toThrow(MoneyError);
  else expect(parseTypedMoney(text, currency, region)).toBe(expected);
};

describe('parseTypedMoney', () => {
  it('has at least 40 rows for each kind of region', () => {
    expect(DOT_ROWS.length).toBeGreaterThanOrEqual(40);
    expect(COMMA_ROWS.length).toBeGreaterThanOrEqual(40);
  });
  describe.each([null, 'en-IN', 'en-US'])('dot decimals (%s)', (region) => {
    it.each(DOT_ROWS)('%j %s -> %s', (...row) => check(region, row));
  });
  describe.each(['de-DE', 'fr-FR', 'es-ES', 'pt-BR', 'pt-PT'])('comma decimals (%s)', (region) => {
    it.each(COMMA_ROWS)('%j %s -> %s', (...row) => check(region, row));
  });
  it.each(REGION_ROWS)('%s reads its own %j', (region, text, currency, minor) => {
    expect(parseTypedMoney(text, currency, region)).toBe(minor);
  });

  it('reads every amount it accepts without a region exactly as parseMoney did', () => {
    for (const [text, currency, expected] of DOT_ROWS) if (expected !== 'refuse' && /[\d.\s]$/.test(text)) expect(parseMoney(text, currency), text).toBe(expected);
  });

  it('refuses very long text at once', () => {
    for (const text of ['9'.repeat(100_000), `1${' '.repeat(100_000)}1x`, `1${' '.repeat(100_000)}INR`, `1${',000'.repeat(25_000)}x`]) for (const region of [null, 'de-DE']) {
      const start = performance.now();
      expect(() => parseTypedMoney(text, 'INR', region)).toThrow(MoneyError);
      expect(performance.now() - start).toBeLessThan(50);
    }
  });

  it('knows which mark each region uses, as Intl does (a new region must be classified)', () => {
    for (const tag of REGION_FORMATS) {
      const mark = new Intl.NumberFormat(tag).formatToParts(1.5).find((part) => part.type === 'decimal')?.value;
      expect(usesCommaDecimal(tag), tag).toBe(mark === ',');
    }
    expect(usesCommaDecimal(null)).toBe(false);
  });

  it('reads back what a field starts with, in every region', () => {
    expect(typedMoneyText(123450, 'EUR', 'de-DE')).toBe('1234,50');
    expect(typedMoneyText(123450, 'EUR', null)).toBe('1234.50');
    for (const region of [null, ...REGION_FORMATS]) for (const currency of ['INR', 'USD', 'EUR', 'JPY', 'KWD']) for (const minor of [0, 5, 50, 123450, 100000000])
      expect(parseTypedMoney(typedMoneyText(minor, currency, region), currency, region), `${region} ${currency} ${minor}`).toBe(minor);
  });

  it('parseAmountField takes numbers and dot decimals, and refuses a malformed grouping', () => {
    expect(parseAmountField(12, 'INR')).toBe(1200);
    expect(parseAmountField('1,234.50', 'INR')).toBe(123450);
    expect(() => parseAmountField('500,00', 'INR')).toThrow(MoneyError);
    expect(() => parseAmountField(Number.NaN, 'INR')).toThrow(MoneyError);
  });
});
