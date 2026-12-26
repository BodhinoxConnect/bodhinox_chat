// Stored details of a console change as staff read them: an amount in paise is shown in rupees, under a label without the unit.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));

import en from '../../../../messages/en.json';
import { keyLabel, useDetailValue } from './console-ui';

function Detail({ name, value }: { name: string; value: unknown }) {
  return `${keyLabel(name)}: ${useDetailValue()(name, value)}`;
}
const read = (name: string, value: unknown) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC"><Detail name={name} value={value} /></NextIntlClientProvider>);

it('shows paise as rupees and any other number as it is', () => {
  expect(read('paise', -20_050)).toBe('Amount: -₹200.50');
  expect(read('after.balance_paise', 1_234_567)).toBe('After balance: ₹12,345.67');
  expect(read('seats', 1200)).toBe('Seats: 1,200');
});
