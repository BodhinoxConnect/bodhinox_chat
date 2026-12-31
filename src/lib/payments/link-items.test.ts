import { describe, expect, it } from 'vitest';
import { MoneyError } from '@/lib/commerce/money';
import { charLength } from '@/lib/instagram/graph-limits';
import {
  ITEM_LIMITS, parsePaymentItems, paymentItemsText, paymentItemsTotal, paymentRequestItemsEnabled, providerDescription, samePaymentItems, type PaymentItem,
} from './link-items';
import { MAX_EXPIRE_MINUTES, paymentLinkMessageText, PaymentLinkError, validateCreateInput } from './links';

const soap: PaymentItem = { name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 };
const candle: PaymentItem = { name: 'Candle', quantity: 1, unit_amount_minor: 10_050 };
const everything: (body: string) => boolean = () => true;
const text = (items: PaymentItem[], currency = 'INR', message = '', fits = everything) =>
  paymentItemsText(message, { items, amountMinor: paymentItemsTotal(items), currency }, fits);

it('is on only for exactly "true"', () => {
  expect(paymentRequestItemsEnabled({ PAYMENT_REQUEST_ITEMS_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', ' true', '1', 'false']) expect(paymentRequestItemsEnabled({ PAYMENT_REQUEST_ITEMS_ENABLED: value })).toBe(false);
});

describe('parsePaymentItems', () => {
  it('keeps the three fields and one line of text per name', () => {
    expect(parsePaymentItems([{ ...soap, name: ' Rose\r\nsoap\u2028 \u202Ebar\u0000 ', extra: 'x' }])).toEqual([{ ...soap, name: 'Rose soap bar' }]);
    expect(parsePaymentItems([{ ...soap, name: 'A\ud83d' }])).toEqual([{ ...soap, name: 'A' }]); // half an emoji cannot be stored
    expect(parsePaymentItems([{ ...soap, unit_amount_minor: 0 }])).not.toBeNull(); // a free extra next to paid lines
  });
  it('drops direction marks, refuses a name that shows nothing, and keeps the joiners inside words and emoji', () => {
    const name = (value: string) => parsePaymentItems([{ ...soap, name: value }])?.[0].name;
    expect(name('\u200eRose\u200f \u061csoap')).toBe('Rose soap');
    for (const blank of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u200b \u200d\u2060', '\u200e\u200f']) expect(name(blank), escape(blank)).toBeUndefined();
    for (const kept of ['\u0915\u094d\u200d\u0937', '\u0d28\u0d4d\u200d', '\u0995\u09cd\u200c\u09b7', '\u{1f469}\u200d\u{1f373}', '\u05e1\u05d1\u05d5\u05df']) {
      expect(name(kept)).toBe(kept);
      // The stored name reads the same again, so a retry is the same request.
      expect(samePaymentItems(parsePaymentItems(parsePaymentItems([{ ...soap, name: kept }])), [{ ...soap, name: kept }])).toBe(true);
    }
  });
  it('refuses anything else', () => {
    const bad: unknown[] = [undefined, null, {}, 'x', [], [null], ['x'], Array(ITEM_LIMITS.lines + 1).fill(soap)];
    for (const name of [undefined, 5, '', ' \n ', 'x'.repeat(81)]) bad.push([{ ...soap, name }]);
    for (const quantity of [0, -1, 1.5, 10_000, '2', NaN, undefined]) bad.push([{ ...soap, quantity }]);
    for (const unit_amount_minor of [-1, 1.5, '100', NaN, Number.MAX_SAFE_INTEGER + 1, undefined]) bad.push([{ ...soap, unit_amount_minor }]);
    for (const value of bad) expect(parsePaymentItems(value), JSON.stringify(value)).toBeNull();
    expect(parsePaymentItems(Array(ITEM_LIMITS.lines).fill({ ...soap, name: 'x'.repeat(80), quantity: 9999 }))).toHaveLength(20);
  });
});

describe('the total', () => {
  it('is exact, and refused when it is out of range', () => {
    expect(paymentItemsTotal([soap, candle])).toBe(60_050);
    const huge = { ...soap, quantity: 1, unit_amount_minor: Number.MAX_SAFE_INTEGER };
    expect(paymentItemsTotal([huge])).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => paymentItemsTotal([huge, { ...soap, quantity: 1, unit_amount_minor: 1 }])).toThrow(MoneyError);
  });
  it('must be the amount of the link', () => {
    const code = (amountMinor: number, items: PaymentItem[]) => {
      try { validateCreateInput({ amountMinor, currency: 'INR', items }); return null; } catch (error) { return (error as PaymentLinkError).code; }
    };
    expect(code(60_050, [soap, candle])).toBeNull();
    expect(code(60_049, [soap, candle])).toBe('items_total');
    expect(code(0, [{ ...soap, unit_amount_minor: 0 }])).toBe('invalid_amount');
    expect(code(1, [{ ...soap, unit_amount_minor: Number.MAX_SAFE_INTEGER }])).toBe('invalid_amount');
  });
});

it('compares lines by what they say, in their order', () => {
  expect(samePaymentItems([soap, candle], [{ unit_amount_minor: 25_000, quantity: 2, name: 'Rose soap' }, candle])).toBe(true);
  expect(samePaymentItems(null, null)).toBe(true);
  for (const other of [null, [soap], [candle, soap], [{ ...soap, name: 'Soap' }, candle], [{ ...soap, quantity: 1 }, candle]]) expect(samePaymentItems([soap, candle], other)).toBe(false);
  expect(samePaymentItems(null, [soap])).toBe(false);
});

describe('the message', () => {
  it('writes each line and the total, with the decimals of the currency', () => {
    expect(paymentLinkMessageText(text([soap, candle], 'INR', 'Hello Asha'), 'https://rzp.io/l/x')).toBe(
      'Hello Asha\n\n• \u2068Rose soap\u2069: 2 × ₹250.00 = ₹500.00\n• \u2068Candle\u2069: ₹100.50\nTotal: ₹600.50\nhttps://rzp.io/l/x');
    expect(text([{ ...soap, unit_amount_minor: 1500 }], 'JPY')).toBe('• \u2068Rose soap\u2069: 2 × ¥1,500 = ¥3,000\nTotal: ¥3,000');
    expect(text([{ ...soap, unit_amount_minor: 1500 }], 'KWD').replace(/\u00a0/g, ' ')).toBe('• \u2068Rose soap\u2069: 2 × KWD 1.500 = KWD 3.000\nTotal: KWD 3.000');
  });
  it('shows formatting characters in a name instead of obeying them', () => {
    const out = text([{ ...candle, name: '*Big* _wax_ ~old~ `code`' }]);
    expect(out).not.toMatch(/[*_~`]/);
    expect(out).toContain('∗Big∗');
    expect(text([{ ...candle, name: '> quote' }])).toMatch(/^• \u2068> quote/);
  });
  it('leaves lines out from the end when it is too long, never the total', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ ...soap, name: `Item ${i + 1} ${'x'.repeat(60)}` }));
    const short = text(items, 'INR', 'Hi', (body) => charLength(body) <= 640);
    expect(charLength(short)).toBeLessThanOrEqual(640);
    expect(short).toMatch(/^Hi\n\n• \u2068Item 1 /);
    expect(short).toMatch(/\n\+ 1\d more\nTotal: ₹10,000\.00$/);
    expect(text(items, 'INR', 'Hi', () => false)).toBe('Hi\n\n+ 20 more\nTotal: ₹10,000.00');
  });
  it('fits WhatsApp with the longest message, lines and amounts', () => {
    const items = Array.from({ length: 20 }, () => ({ name: 'x'.repeat(80), quantity: 9999, unit_amount_minor: 45_000_000_000 }));
    expect(paymentLinkMessageText(text(items, 'INR', 'm'.repeat(900)), `https://rzp.io/${'l'.repeat(100)}`).length).toBeLessThanOrEqual(4096);
  });
});

describe('what the payment page says', () => {
  it('is the description alone without lines, and both with them', () => {
    expect(providerDescription('Order 7', null, 2048)).toBe('Order 7');
    expect(providerDescription(null, null, 2048)).toBeUndefined();
    expect(providerDescription('Order 7', [soap, candle], 2048)).toBe('Order 7: 2 × Rose soap, 1 × Candle');
    expect(providerDescription(null, [soap], 2048)).toBe('2 × Rose soap');
  });
  it('is cut to the limit between whole characters', () => {
    for (const lead of [2040, 2041, 2042, 2043]) {
      const cut = providerDescription('d'.repeat(lead), [{ ...soap, name: '😀😀😀' }], 2048)!;
      expect(cut.length).toBeLessThanOrEqual(2048);
      expect(cut).not.toMatch(/\p{Cs}/u);
      expect(cut.endsWith('…')).toBe(true);
    }
  });
});

it('the browser and the server have the same last day', () => expect(MAX_EXPIRE_MINUTES).toBe(180 * 24 * 60));
