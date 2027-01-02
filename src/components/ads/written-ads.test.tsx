import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import en from '@app-messages';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import type { WrittenDto } from '@/lib/meta-ads/written';
import { AdWriter } from './ad-writer';
import { WrittenAds } from './written-ads';

const intl = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const ad = (i: number, over: Partial<WrittenDto> = {}): WrittenDto => ({ id: `w${i}`, kind: 'whatsapp', shape: 'square', about: `Lamps ${i}`, people: '', linkUrl: '', productPhoto: false,
  byName: 'Asha Rao', createdAt: '2027-01-01T06:30:00.000Z', ...over });
const list = (ads: WrittenDto[] | null, failed = false) => intl(<WrittenAds list={ads} failed={failed} busyId={null} onRetry={() => {}} onOpen={() => {}} onDelete={() => {}} />);
const writer = (canKeep?: boolean) => intl(<AdWriter shown={false} adAccountId="1" accountName={null} currency="INR" pageName={null} canKeep={canKeep} onRun={() => {}} />);

it('shows what for, who and when, five at first, and nothing while there are none', () => {
  const html = list(Array.from({ length: 7 }, (_, i) => ad(i)));
  expect(html.match(/<li/g)).toHaveLength(5);
  expect(html).toContain('Asha Rao · Jan 1, 2027');
  expect(html).toContain('Show all 7');
  expect(list([ad(1, { about: '', byName: null })])).toContain(en.Ads.writer.written.untitled);
  expect([list([]), list(null)]).toEqual(['', '']);
  expect(list(null, true)).toContain(en.Ads.writer.written.loadFailed);
});

it('has the web page button only with the switch on', () => {
  expect(writer()).not.toContain(en.Ads.writer.pageLink);
  expect(writer(true)).toContain(en.Ads.writer.pageLink);
});
