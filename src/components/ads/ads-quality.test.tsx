// Cost per qualified lead in "From ad to customer" (backlog 314): in the table and the phone list only when the rows carry it.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import type { ChatQualityRow } from '@/lib/meta-ads/reports';

const h = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
// Static rendering runs no effects: the rows read after mount are given as the state's first value.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: (initial: unknown) => react.useState(initial === null ? h.rows : initial) };
});
import en from '../../../messages/en.json';
import { AdsQuality } from './ads-quality';

const row = (over: Partial<ChatQualityRow>): ChatQualityRow => ({ adId: '1', name: 'Ad', currency: 'INR', spend: 200, chats: 4, replied: 3, deals: 3, won: 0, ...over });
function render(...rows: ChatQualityRow[]) {
  h.rows = rows;
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><AdsQuality range={{ from: '2026-11-01', to: '2026-11-07' } as never} adAccountId={null} /></NextIntlClientProvider>);
  const text = (part: string) => part.split(/<[^>]+>/).join('');
  const cells = (tag: string) => html.split(`<${tag} `).slice(1).map((part) => text(`<${tag} ${part.split(`</${tag}>`)[0]}`).trim());
  return { all: text(html), list: text(html.split('</ul>')[0]), head: cells('th'), body: cells('td') };
}

it('shows the cost and the people in the table and the phone list, and explains it', () => {
  const page = render(row({ qualified: 2 }));
  const column = page.head.indexOf('Cost per qualified lead');
  expect(column).toBe(page.head.indexOf('Cost per won lead') - 1);
  expect(page.body[column]).toBe('₹100.00 2 people');
  expect(page.list).toContain('Cost per qualified lead ₹100.00 · 2 people');
  expect(page.all).toContain('Lead forms are not included.');
});

it('shows a dash without spend and without a lead', () => {
  const page = render(row({ qualified: 1, spend: 0, currency: null }), row({ adId: '2', qualified: 0, deals: 0 }));
  const column = page.head.indexOf('Cost per qualified lead');
  expect(page.body[column]).toBe('- 1 person');
  expect(page.body[page.head.length + column]).toBe('- 0 people');
});

it('leaves out every deal column and line when the rows carry no deal figures', () => {
  const page = render(row({ deals: undefined, won: undefined }));
  expect(page.head).toEqual(['Ad', 'Spend', 'Chats', 'Answered', 'Cost per chat']);
  expect(page.body).toEqual(['Ad', '₹200.00', '4', '3 75%', '₹50.00']);
  expect(page.list).toContain('Chats 4 · Answered 3Cost per chat ₹50.00');
  expect(page.all).not.toMatch(/Leads \d|Won|qualified/);
});

it('is the table as before when the rows do not carry it', () => {
  const page = render(row({}));
  expect(page.head).toEqual(['Ad', 'Spend', 'Chats', 'Answered', 'Leads', 'Won', 'Cost per chat', 'Cost per won lead']);
  expect(page.body).toHaveLength(8);
  expect(page.all).not.toMatch(/qualified/i);
});
