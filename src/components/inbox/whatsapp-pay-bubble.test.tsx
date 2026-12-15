import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { payChip, WhatsAppPayBubble, whatsAppPayFromPayload, type PayChip } from './whatsapp-pay-bubble';

const payload = (status: PayChip, expires_at: string | null = null) => ({
  kind: 'whatsapp_pay', request_id: 'r1', reference_id: 'wp_x', body: 'Please pay for order 7', currency: 'INR', total_minor: 24000,
  items: [{ name: 'Tea', quantity: 2, amount_minor: 12000 }], status, expires_at,
});
const render = (raw: unknown, now?: number) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <WhatsAppPayBubble payload={whatsAppPayFromPayload(raw)!} now={now} />
  </NextIntlClientProvider>,
);

describe('WhatsAppPayBubble', () => {
  it.each([
    ['waiting', 'Waiting'], ['paid', 'Paid'], ['failed', 'Failed'], ['cancelled', 'Cancelled'], ['expired', 'Expired'],
  ] as Array<[PayChip, string]>)('renders the %s chip', (status, label) => {
    const html = render(payload(status));
    expect(html).toContain(`data-chip="${status}"`);
    expect(html).toContain(label);
    expect(html).toContain('Please pay for order 7');
    expect(html).toContain('Tea × 2');
    expect(html).toContain('Review and pay');
    expect(html).toMatch(/240/);
  });

  it('shows expired for a waiting request past its expiry', () => {
    const past = '2027-01-01T00:00:00.000Z';
    expect(payChip({ status: 'waiting', expires_at: past }, Date.parse(past) + 1)).toBe('expired');
    expect(payChip({ status: 'waiting', expires_at: past }, Date.parse(past) - 1)).toBe('waiting');
    expect(payChip({ status: 'paid', expires_at: past }, Date.parse(past) + 1)).toBe('paid');
    expect(render(payload('waiting', past), Date.parse(past) + 1)).toContain('data-chip="expired"');
  });

  it('whatsAppPayFromPayload returns null for ordinary interactive payloads', () => {
    expect(whatsAppPayFromPayload(null)).toBeNull();
    expect(whatsAppPayFromPayload({ type: 'button', body: { text: 'Hi' }, action: { buttons: [] } })).toBeNull();
    expect(whatsAppPayFromPayload({ kind: 'payment_card', text: 'x' })).toBeNull();
    expect(whatsAppPayFromPayload({ ...payload('waiting'), total_minor: 'x' })).toBeNull();
    expect(whatsAppPayFromPayload(payload('paid'))).toMatchObject({ request_id: 'r1', status: 'paid' });
  });
});
