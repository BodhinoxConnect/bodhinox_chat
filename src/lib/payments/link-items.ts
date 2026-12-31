/**
 * Backlog 332: the item lines of a payment request (payment_links.items). The amount of the link is their sum, worked out on the
 * server; the dialog uses the same functions for the total it shows. Pure and client-safe.
 *
 * PAYMENT_REQUEST_ITEMS_ENABLED (web, off unless exactly `true`, read at run time) allows new lines and a chosen expiry date. Lines
 * already stored stay with their link: they are shown, sent and given to the provider the same way when it is off.
 */
import { MAX_MINOR, MoneyError } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';
import { getT } from '@/lib/i18n/translate';

export const paymentRequestItemsEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.PAYMENT_REQUEST_ITEMS_ENABLED === 'true';

export const ITEM_LIMITS = { lines: 20, nameChars: 80, quantity: 9999 } as const;

/** How far ahead a link may end (MAX_EXPIRE_MINUTES of links.ts, which the browser cannot import). */
export const MAX_EXPIRE_DAYS = 180;

export interface PaymentItem {
  name: string;
  quantity: number;
  /** The price of one, in the currency's minor units. */
  unit_amount_minor: number;
}

/** One line of text: line breaks and other control characters become a space, text-direction marks and broken characters go. Empty when nothing of it can be seen (only zero-width characters). */
const cleanName = (name: string) => {
  const clean = name.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\p{Cs}/gu, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return /[^\p{Default_Ignorable_Code_Point}\s]/u.test(clean) ? clean : '';
};

/** The lines of a request body or a stored row, in one fixed shape; null when anything about them is not right. */
export function parsePaymentItems(value: unknown): PaymentItem[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > ITEM_LIMITS.lines) return null;
  const items: PaymentItem[] = [];
  for (const line of value as Partial<Record<keyof PaymentItem, unknown>>[]) {
    const name = typeof line?.name === 'string' ? cleanName(line.name) : '';
    if (!name || name.length > ITEM_LIMITS.nameChars) return null;
    const { quantity, unit_amount_minor: unit } = line;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > ITEM_LIMITS.quantity) return null;
    if (typeof unit !== 'number' || !Number.isSafeInteger(unit) || unit < 0) return null;
    items.push({ name, quantity, unit_amount_minor: unit });
  }
  return items;
}

/** The sum of the lines in minor units; throws MoneyError when it is out of range. */
export function paymentItemsTotal(items: readonly Pick<PaymentItem, 'quantity' | 'unit_amount_minor'>[]): number {
  const total = items.reduce((sum, item) => sum + BigInt(item.quantity) * BigInt(item.unit_amount_minor), BigInt(0));
  if (total > BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return Number(total);
}

/** Whether two sets of lines ask for the same thing (a stored one has its keys in another order). */
export const samePaymentItems = (a: readonly PaymentItem[] | null, b: readonly PaymentItem[] | null): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((item, i) => {
    const other = b![i];
    return item.name === other.name && item.quantity === other.quantity && item.unit_amount_minor === other.unit_amount_minor;
  });

/** WhatsApp reads these as bold, italic, struck through and code: a look-alike shows the same and does nothing. */
const LOOK_ALIKE: Record<string, string> = { '*': '\u2217', _: '\uff3f', '~': '\u223c', '`': '\u02cb' };

const itemLine = (item: PaymentItem, currency: string) => {
  // Isolated, so a name written from right to left does not move the numbers after it.
  const name = `\u2068${item.name.replace(/[*_~`]/g, (c) => LOOK_ALIKE[c])}\u2069`;
  const one = formatMoney(item.unit_amount_minor, currency);
  return item.quantity === 1 ? `\u2022 ${name}: ${one}`
    : `\u2022 ${name}: ${item.quantity} \u00d7 ${one} = ${formatMoney(paymentItemsTotal([item]), currency)}`;
};

/**
 * What the customer reads above the link: the message, each line, the total. When `fits` refuses it, lines are left out from the
 * end and counted ("+ 3 more"); the total always stays.
 */
export function paymentItemsText(message: string, link: { items: readonly PaymentItem[]; amountMinor: number; currency: string }, fits: (text: string) => boolean): string {
  const t = getT('OrderNotices');
  const lines = link.items.map((item) => itemLine(item, link.currency));
  const total = t('paymentItemsTotal', { amount: formatMoney(link.amountMinor, link.currency) });
  for (let shown = lines.length; ; shown--) {
    const more = lines.length - shown;
    const list = [...lines.slice(0, shown), ...(more ? [t('paymentItemsMore', { count: more })] : []), total].join('\n');
    const text = message ? `${message}\n\n${list}` : list;
    if (shown === 0 || fits(text)) return text;
  }
}

/**
 * What the payment page says: the description and the lines, cut to `max` between whole characters. Made from the stored row only,
 * so a create that is tried again sends the same.
 */
export function providerDescription(description: string | null, items: readonly PaymentItem[] | null, max: number): string | undefined {
  if (!items) return description ?? undefined;
  const text = [description, items.map((item) => `${item.quantity} \u00d7 ${item.name}`).join(', ')].filter(Boolean).join(': ');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}\u2026`;
}
