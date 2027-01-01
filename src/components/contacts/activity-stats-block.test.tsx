// A contact's activity details: the label, the figures, a customer who never wrote, and the line when nothing could be counted.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it } from 'vitest';
import type { ContactActivityStats } from '@/lib/contacts/activity-stats';
import en from '../../../messages/en.json';
import { SidebarCommerce } from '../inbox/sidebar-commerce';
import { ActivityStatsBlock } from './activity-stats';

const stats: ContactActivityStats = {
  status: 'active', last_wrote_at: '2026-12-20T10:00:00.000Z', active_days: 30, days: 90,
  templates_sent: 4, messages_sent: 1234, messages_received: 56, handed_over: 7,
};
const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={en}>{node}</NextIntlClientProvider>);
const panel = (activity?: ContactActivityStats | null) => html(
  <SidebarCommerce contactId="c" summary={{ orders: null, payments: null, deals: { count: 0, items: [] }, ...(activity !== undefined && { activity }) }} />);

it('shows the figures and says what they mean', () => {
  const out = html(<ActivityStatsBlock stats={stats} />);
  for (const text of ['Dec 20, 2026', '1,234', '>56<', '>4<', '>7<', 'wrote in the last 30 days', 'Only chats you can see']) expect(out, text).toContain(text);
  expect(html(<ActivityStatsBlock stats={{ ...stats, last_wrote_at: null }} />)).not.toContain('Last wrote');
});

it('names the state in the side panel, and shows nothing while the switch is off', () => {
  expect(panel(stats)).toContain('>Activity<');
  expect(panel(stats)).toContain('Last 90 days');
  expect(panel(stats)).toContain('>Active<');
  expect(panel({ ...stats, status: 'inactive' })).toContain('>Inactive<');
  expect(panel({ ...stats, status: 'none', last_wrote_at: null })).toContain('Has not written yet');
  expect(panel(null)).toContain('The counts could not be loaded.');
  expect(panel()).not.toContain('Activity');
});

it('names the recommended products in the side panel, and nothing for a viewer or while the switch is off (backlog 357)', () => {
  const withPicks = (picks?: { id: string; name: string }[] | null) => html(
    <SidebarCommerce contactId="c" summary={{ orders: null, payments: null, deals: { count: 0, items: [] }, ...(picks !== undefined && { picks }) }} />);
  expect(withPicks([{ id: '1', name: 'Blue mug' }, { id: '2', name: 'Lamp' }])).toMatch(/Recommended products[^]*Blue mug[^]*Lamp/);
  expect(withPicks([])).toContain('No product fits right now.');
  for (const none of [withPicks(null), withPicks()]) expect(none).not.toContain('Recommended products');
});
