import { formatMoney } from '@/lib/format/money';

/** A price as the shop writes it; nothing without a currency. `code`: the currency's letters after it, unless the price has them already. */
export function priceText(minor: number, currency: string | null | undefined, locale: string, code = false): string {
  if (!currency) return '';
  const text = formatMoney(minor, currency, { locale }), letters = currency.trim().toUpperCase();
  return code && !text.includes(letters) ? `${text}\u00a0${letters}` : text;
}
