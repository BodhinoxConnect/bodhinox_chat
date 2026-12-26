import { formatMoney } from '@/lib/format/money';

/** How much less `now` is than `before`, in percent; 0 when it is not less. Never 100 while there is still something to pay. */
export function percentOff(now: number, before: number | null): number {
  if (before === null || before <= now) return 0;
  return Math.min(now > 0 ? 99 : 100, Math.round((1 - now / before) * 100));
}

/** A price as the shop writes it; nothing without a currency. `code`: the currency's letters after it, unless the price has them already. */
export function priceText(minor: number, currency: string | null | undefined, locale: string, code = false): string {
  if (!currency) return '';
  const text = formatMoney(minor, currency, { locale }), letters = currency.trim().toUpperCase();
  return code && !text.includes(letters) ? `${text}\u00a0${letters}` : text;
}
