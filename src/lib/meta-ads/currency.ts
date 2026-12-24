// Whether an amount in our minor units is the number Meta expects for that currency. Budgets, bids and cost caps are
// sent as our minor units (ISO 4217 decimals), while Meta counts some currencies differently (whole forints, not
// hundredths; hundredths of a Jordanian dinar, not thousandths), so the same number would be 10 or 100 times too much.
// Until amounts are converted, money is only sent where both agree. Pure, so the screens can ask too.
import { currencyExponent } from '@/lib/commerce/money';

/** Meta's table: https://developers.facebook.com/documentation/ads-commerce/marketing-api/currencies (read 2026-12-24). */
const OFFSET_1 = 'CLP COP CRC HUF IDR ISK JPY KRW PYG TWD VND';
const OFFSET_100 = 'AED ARS AUD BDT BGN BHD BOB BRL CAD CHF CNY CZK DKK DZD EGP EUR FBZ GBP GTQ HKD HNL HRK ILS INR JOD KES LTL LVL MOP '
  + 'MXN MYR NGN NIO NOK NZD PEN PHP PKR PLN QAR RON RSD RUB SAR SEK SGD SKK THB TRY UAH USD UYU VEF VES ZAR';

/** How many of Meta's units make one unit of the currency. */
export const META_CURRENCY_OFFSETS: ReadonlyMap<string, number> = new Map([
  ...OFFSET_1.split(' ').map((code) => [code, 1] as const),
  ...OFFSET_100.split(' ').map((code) => [code, 100] as const),
]);

/** False for a currency Meta counts differently, one missing from its table (KWD), and an unknown one. */
export function moneyMatchesMeta(currency: string | null | undefined): boolean {
  const offset = currency ? META_CURRENCY_OFFSETS.get(currency) : undefined;
  return offset !== undefined && offset === 10 ** currencyExponent(currency!);
}
