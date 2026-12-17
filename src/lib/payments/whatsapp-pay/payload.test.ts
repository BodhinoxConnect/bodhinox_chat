import { describe, expect, it } from 'vitest';
import { WhatsAppPayError } from './errors';
import {
  bubblePayload, normalizeBody, normalizeOrder, requestReference, validateExpiry, WA_PAY_MAX_MINOR, WA_PAY_REFERENCE,
} from './payload';

const A = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';
const code = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof WhatsAppPayError ? error.code : 'other'; }
  return null;
};

describe('requestReference', () => {
  it('is 35 characters, Meta-safe, stable per account, user and client id, and different across them', () => {
    const ref = requestReference(A, U, R);
    expect(ref).toHaveLength(35);
    expect(ref).toMatch(WA_PAY_REFERENCE);
    expect(requestReference(A, U, R)).toBe(ref);
    expect(requestReference(U, U, R)).not.toBe(ref);
    expect(requestReference(A, A, R)).not.toBe(ref);
    expect(requestReference(A, U, U)).not.toBe(ref);
  });
});

describe('normalizeOrder', () => {
  it('turns a single amount into one item with subtotal = total and tax 0', () => {
    expect(normalizeOrder({ amountMinor: 49950, description: 'Consultation', defaultItemName: 'Payment' })).toEqual({
      items: [{ name: 'Consultation', amountMinor: 49950, quantity: 1 }],
      totals: { subtotalMinor: 49950, taxMinor: 0, shippingMinor: 0, discountMinor: 0, amountMinor: 49950 },
    });
    expect(normalizeOrder({ amountMinor: 100, defaultItemName: 'Payment' }).items[0].name).toBe('Payment');
  });

  it('sums items into the subtotal and adds tax and shipping, less discount', () => {
    const { totals } = normalizeOrder({
      items: [{ name: 'Tea', amountMinor: 12000, quantity: 2 }, { name: 'Cup', amountMinor: 5000, quantity: 1 }],
      taxMinor: 1000, shippingMinor: 500, discountMinor: 2000, defaultItemName: 'Payment',
    });
    expect(totals).toEqual({ subtotalMinor: 29000, taxMinor: 1000, shippingMinor: 500, discountMinor: 2000, amountMinor: 28500 });
  });

  it('refuses a stated total that does not match the items', () => {
    expect(code(() => normalizeOrder({ amountMinor: 30000, items: [{ name: 'Tea', amountMinor: 12000, quantity: 2 }], defaultItemName: 'x' })))
      .toBe('totals_mismatch');
    expect(code(() => normalizeOrder({ amountMinor: 1000, discountMinor: 1000, taxMinor: 0, defaultItemName: 'x', items: null })))
      .toBe(null);
    expect(code(() => normalizeOrder({ amountMinor: 1000, taxMinor: 1000, defaultItemName: 'x' }))).toBe('totals_mismatch');
  });

  it('refuses amounts below Rs 1 and above Rs 5,00,000', () => {
    expect(code(() => normalizeOrder({ amountMinor: 99, defaultItemName: 'x' }))).toBe('invalid_amount');
    expect(code(() => normalizeOrder({ amountMinor: 0, defaultItemName: 'x' }))).toBe('invalid_amount');
    expect(code(() => normalizeOrder({ amountMinor: 12.5, defaultItemName: 'x' }))).toBe('invalid_amount');
    expect(code(() => normalizeOrder({ amountMinor: WA_PAY_MAX_MINOR + 1, defaultItemName: 'x' }))).toBe('amount_too_large');
    expect(code(() => normalizeOrder({ amountMinor: WA_PAY_MAX_MINOR, defaultItemName: 'x' }))).toBe(null);
    expect(code(() => normalizeOrder({ items: [{ name: 'Gold', amountMinor: WA_PAY_MAX_MINOR, quantity: 2 }], defaultItemName: 'x' })))
      .toBe('amount_too_large');
  });

  it('refuses non-integer or zero quantities and empty names', () => {
    expect(code(() => normalizeOrder({ items: [{ name: 'Tea', amountMinor: 100, quantity: 0 }], defaultItemName: 'x' }))).toBe('invalid_items');
    expect(code(() => normalizeOrder({ items: [{ name: 'Tea', amountMinor: 100, quantity: 1.5 }], defaultItemName: 'x' }))).toBe('invalid_items');
    expect(code(() => normalizeOrder({ items: [{ name: '  ', amountMinor: 100, quantity: 1 }], defaultItemName: 'x' }))).toBe('invalid_items');
    expect(code(() => normalizeOrder({ items: [{ name: 'Tea', amountMinor: -1, quantity: 1 }], defaultItemName: 'x' }))).toBe('invalid_items');
  });

  it('cuts item names to 60 characters', () => {
    const { items } = normalizeOrder({ items: [{ name: 'x'.repeat(80), amountMinor: 100, quantity: 1 }], defaultItemName: 'y' });
    expect(items[0].name).toHaveLength(60);
    expect(normalizeOrder({ amountMinor: 100, description: 'd'.repeat(70), defaultItemName: 'y' }).items[0].name).toHaveLength(60);
  });
});

describe('message and expiry', () => {
  it('refuses an empty or over-1024-character message', () => {
    expect(normalizeBody('  Pay here  ')).toBe('Pay here');
    expect(code(() => normalizeBody('x'.repeat(1025)))).toBe('invalid_message');
    expect(code(() => normalizeBody('   '))).toBe('invalid_message');
    expect(code(() => normalizeBody('x'.repeat(1024)))).toBe(null);
  });

  it('refuses an expiry under 5 minutes ahead', () => {
    const now = Date.UTC(2027, 0, 1);
    expect(code(() => validateExpiry(new Date(now + 4 * 60_000), now))).toBe('invalid_expiry');
    expect(code(() => validateExpiry(new Date(now + 5 * 60_000), now))).toBe(null);
    expect(code(() => validateExpiry(null, now))).toBe(null);
  });
});

it('builds the waiting bubble payload from a row', () => {
  expect(bubblePayload({ id: 'r1', reference_id: 'wp_x', body_text: 'Pay', amount_minor: BigInt(24000),
    items: [{ name: 'Tea', amount_minor: 12000, quantity: 2 }], expires_at: new Date('2027-01-01T00:00:00Z') })).toEqual({
    kind: 'whatsapp_pay', request_id: 'r1', reference_id: 'wp_x', body: 'Pay', currency: 'INR', total_minor: 24000,
    items: [{ name: 'Tea', quantity: 2, amount_minor: 12000 }], status: 'waiting', expires_at: '2027-01-01T00:00:00.000Z',
  });
});
