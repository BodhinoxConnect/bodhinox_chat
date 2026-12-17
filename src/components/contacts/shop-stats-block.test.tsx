// A contact's shop figures: nothing without figures, one amount per currency, and the capped note.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import type { ShopStats } from '@/lib/contacts/commerce-summary';
import en from '../../../messages/en.json';
import { ShopStatsBlock } from './shop-stats';

const stats: ShopStats = {
  orders: 3, capped: false, first_order_at: '2026-01-01T10:00:00.000Z', last_order_at: '2026-01-21T10:00:00.000Z', avg_days_between: 10,
  spend: [{ currency: 'INR', orders: 2, net_minor: 30000, avg_minor: 15000 }, { currency: 'USD', orders: 1, net_minor: 2500, avg_minor: 2500 }],
  categories: [{ id: 'a', name: 'Oils', units: 5 }, { id: 'b', name: 'Soaps', units: 2 }],
};
const html = (value: ShopStats | null) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={{ Contacts: { shopStats: en.Contacts.shopStats } }}>
      <ShopStatsBlock stats={value} />
    </NextIntlClientProvider>,
  );

describe('ShopStatsBlock', () => {
  it('renders nothing without figures or paid orders', () => {
    expect(html(null)).toBe('');
    expect(html({ ...stats, orders: 0 })).toBe('');
  });

  it('shows each currency on its own line, the rhythm and the categories', () => {
    const out = html(stats);
    for (const text of ['₹300', '₹150', '$25', 'Jan 1, 2026', 'Jan 21, 2026', 'About 10 days', 'Oils', 'Soaps']) expect(out, text).toContain(text);
    expect(out).not.toContain('Figures cover');
  });

  it('leaves out the rhythm for one order and says when the figures are capped', () => {
    expect(html({ ...stats, avg_days_between: null })).not.toContain('Time between orders');
    expect(html({ ...stats, orders: 1000, capped: true })).toContain('newest 1,000 paid orders');
  });
});
