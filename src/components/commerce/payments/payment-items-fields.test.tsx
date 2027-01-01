import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { PaymentLinkItem } from './payment-api';
import { PaymentItemsFields, readPaymentItems, type ItemDraft } from './payment-items-fields';
import { LinkItems, sendAgainBody } from './payments-list';

const draw = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const soap: ItemDraft = { id: 'a', name: 'Rose soap', quantity: '2', price: '250' };
const fields = (items: ItemDraft[], currency = 'INR') => draw(<PaymentItemsFields items={items} currency={currency} onChange={() => {}} />);

it('starts with only the button to add an item', () => {
  const html = fields([]);
  expect(html).toContain('Add item');
  expect(html).not.toContain('Total');
  expect(html).not.toContain('<input');
});

it('names every control and shows the running total of the lines it can read', () => {
  const html = fields([soap, { ...soap, id: 'b', quantity: '1', price: 'x' }]);
  for (const name of ['Item 1', 'Item 2', 'Item name', 'Quantity', 'Price each', 'Remove item 1', 'Remove item 2']) expect(html).toContain(`aria-label="${name}"`);
  expect(html).toMatch(/aria-live="polite"[^>]*>Total \S*500\.00</);
  expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
});

it('takes 20 lines at most', () => {
  const button = (count: number) => /<button(?:(?!<button).)*Add item/.exec(fields(Array.from({ length: count }, (_, i) => ({ ...soap, id: String(i) }))))![0];
  expect(button(19)).not.toMatch(/ disabled=""/);
  expect(button(20)).toMatch(/ disabled=""/);
});

it('reads the prices in the decimals of the currency', () => {
  expect(readPaymentItems([{ ...soap, price: '1500' }], 'JPY')).toEqual({ items: [{ name: 'Rose soap', quantity: 2, unit_amount_minor: 1500 }], total: 3000 });
  expect(readPaymentItems([{ ...soap, price: '1.5' }], 'JPY')).toBeNull();
  expect(readPaymentItems([{ ...soap, price: '1.234' }], 'KWD')?.total).toBe(2468);
  expect(readPaymentItems([{ ...soap, price: '1.234' }], 'INR')).toBeNull();
});

const link = { id: 'l', amount_minor: 50_000, currency: 'INR', description: null, items: [{ name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 }],
  order_id: null, conversation_id: 'c', contact_id: 'k', status: 'expired' } as unknown as PaymentLinkItem;

it('the list of links shows the lines of a link that has them', () => {
  expect(draw(<LinkItems link={link} />)).toMatch(/1 item<.*Rose soap: .*2 × ₹250\.00/);
  expect(draw(<LinkItems link={{ ...link, items: null }} />)).toBe('');
});

it('"Send again" asks for the same lines, or only the amount while the switch is off', () => {
  expect(sendAgainBody(link, true)).toEqual({ amount: '500.00', currency: 'INR', description: undefined, items: link.items, conversation_id: 'c', send: true });
  expect(sendAgainBody(link, false)).not.toHaveProperty('items');
});
