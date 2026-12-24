/**
 * Amounts a person types, in the active region's number format (src/lib/format/region.ts). Every screen
 * with an amount field reads and fills it through this file, so what is shown is what is read back. The
 * server has no region: send it minor units or canonicalAmount().
 */
import { currencyExponent, isCurrencyCode, minorToDecimalString, parseMoney, parseTypedMoney, typedMoneyText } from '@/lib/commerce/money';
import { activeRegion } from './region';

/** Typed text to minor units; throws MoneyError when it is not clearly one amount. */
export function parseMoneyInput(text: string, currency: string): number {
  return parseTypedMoney(text, currency, activeRegion());
}

/** What an amount field starts with: no grouping, no symbol. */
export function moneyInputText(minor: number | bigint, currency: string): string {
  return typedMoneyText(minor, currency, activeRegion());
}

/** Typed text as the "1234.50" string the API takes; throws MoneyError like parseMoneyInput. */
export function canonicalAmount(text: string, currency: string): string {
  return minorToDecimalString(parseMoneyInput(text, currency), currency);
}

/** "1234.50" as this region types it, for placeholders and the "type the amount again" message. */
export function moneyInputExample(currency: string): string {
  const exponent = currencyExponent(currency);
  return moneyInputText(1234 * 10 ** exponent + (exponent > 0 ? 5 * 10 ** (exponent - 1) : 0), currency);
}

/** The other way round: an API or saved "1234.50" as this region types it; throws MoneyError. */
export function canonicalInputText(canonical: string, currency: string): string {
  return moneyInputText(parseMoney(canonical, currency), currency);
}

/** Stands in while the currency is not known: four decimals, so no real amount is refused or rounded. */
const ANY_CURRENCY = 'CLF';
const codeOr = (currency: string | null) => (currency && isCurrencyCode(currency) ? currency : ANY_CURRENCY);
/** "12.0000" → "12", "12.5000" → "12.5": the stand-in's extra zeros mean nothing. */
const withoutExtraZeros = (text: string) => text.replace(/[.,]?0+$/, '');

/** Whether the typed text is clearly one amount above zero. The currency may not be known yet. */
export function isTypedAmount(text: string, currency: string | null): boolean {
  try {
    return parseMoneyInput(text, codeOr(currency)) > 0;
  } catch {
    return false;
  }
}

/** The amount field after a press of - or +, `by` whole units; never below nothing, and unclear text counts as nothing. */
export function stepMoneyInput(text: string, by: number, currency: string | null): string {
  const code = codeOr(currency);
  const unit = 10 ** currencyExponent(code);
  let minor = 0;
  try {
    minor = parseMoneyInput(text, code);
  } catch {
    // Starts from nothing.
  }
  const next = Math.max(0, minor + by * unit);
  if (next === 0) return '';
  if (next % unit === 0) return String(next / unit);
  const typed = moneyInputText(next, code);
  return code === ANY_CURRENCY ? withoutExtraZeros(typed) : typed;
}

/**
 * Typed text to major units for a number that belongs to no single currency (an ad rule covers every ad account);
 * NaN when it is unclear. "12,50" can only be 12.50, so it is read in every region.
 */
export function parseMajorInput(text: string): number {
  const typed = text.trim();
  if (/^\d+,\d{1,2}$/.test(typed)) return Number(typed.replace(',', '.'));
  try {
    return Number(canonicalAmount(typed, ANY_CURRENCY));
  } catch {
    return NaN;
  }
}

/** What a parseMajorInput field starts with; empty when the number is too large to write exactly (from about 900 billion). */
export function majorInputText(value: number): string {
  const minor = Math.round(value * 10_000);
  return Number.isSafeInteger(minor) ? withoutExtraZeros(moneyInputText(minor, ANY_CURRENCY)) : '';
}
