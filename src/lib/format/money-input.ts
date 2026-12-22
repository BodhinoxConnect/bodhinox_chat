/**
 * Amounts a person types, in the active region's number format (src/lib/format/region.ts). Every screen
 * with an amount field reads and fills it through this file, so what is shown is what is read back. The
 * server has no region: send it minor units or canonicalAmount().
 */
import { currencyExponent, minorToDecimalString, parseTypedMoney, typedMoneyText } from '@/lib/commerce/money';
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
