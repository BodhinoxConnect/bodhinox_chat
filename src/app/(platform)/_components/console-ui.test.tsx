// Stored details of a console change as staff read them: an amount in paise is shown in rupees, under a label without the unit.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));

import en from '../../../../messages/en.json';
import { keyLabel, useDetailValue } from './console-ui';

function Detail({ name, value, all }: { name: string; value: unknown; all?: Record<string, unknown> }) {
  return `${keyLabel(name)}: ${useDetailValue()(name, value, all)}`;
}
const read = (name: string, value: unknown, all?: Record<string, unknown>) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC"><Detail name={name} value={value} all={all} /></NextIntlClientProvider>);

it('shows paise as rupees and any other number as it is', () => {
  expect(read('paise', -20_050)).toBe('Amount: -₹200.50');
  expect(read('after.balance_paise', 1_234_567)).toBe('After balance: ₹12,345.67');
  expect(read('seats', 1200)).toBe('Seats: 1,200');
});

it('shows *_minor in the currency beside it, and without one as a plain amount', () => {
  expect(read('refunded_minor', 118_000, { refunded_minor: 118_000, currency: 'INR' })).toBe('Refunded: ₹1,180.00');
  expect(read('after.amount_minor', 4_900, { 'after.amount_minor': 4_900, 'after.currency': 'USD', currency: 'INR' })).toBe('After amount: $49.00');
  // What a top-up should have been is in rupees, whatever the payment beside it was in.
  expect(read('expected_paise', 118_000, { expected_paise: 118_000, currency: 'USD' })).toBe('Expected: ₹1,180.00');
  for (const currency of [null, 'rupees']) expect(read('amount_minor', 118_000, { currency })).toBe('Amount: 1,180.00');
});

it('reads the payments of a deleted workspace as words, never as JSON', () => {
  expect(read('payments', [{ payment_id: 'pay_one', left_paise: 50_000, refundable_paise: 9_900, refundable_with_gst_paise: 11_682 }, { payment_id: 'pay_two', left_paise: 100 }]))
    .toBe('Payments: Payment id: pay_one, Left: ₹500.00, Refundable: ₹99.00, Refundable with GST: ₹116.82; Payment id: pay_two, Left: ₹1.00');
  expect(read('uncredited_payment_ids', ['pay_one', 'pay_two'])).toBe('Uncredited payment ids: pay_one, pay_two');
});
