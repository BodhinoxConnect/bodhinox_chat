import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { AudiencesGone, keptAudiences, savedSales, statusFits, pageChoice, PageField } from './create-ad-dialog';

describe('a website ad aimed at sales', () => {
  it('is saved as sales also while no pixel is chosen, never as visits', () => {
    expect(savedSales(true, '900', 'PURCHASE')).toEqual({ pixelId: '900', event: 'PURCHASE' });
    expect(savedSales(true, '', 'ADD_TO_CART')).toEqual({ pixelId: '', event: 'ADD_TO_CART' });
    expect(savedSales(false, '900', 'PURCHASE')).toBeUndefined();
  });

  it('has no WhatsApp Status; visits and WhatsApp ads have', () => {
    expect([statusFits('website', true), statusFits('website', false), statusFits('whatsapp', false), statusFits('messenger', false)]).toEqual([false, true, true, false]);
  });
});

describe('the audiences of a setup or an earlier ad', () => {
  it('keeps the usable ones and counts every one that is lost, here or on the server', () => {
    expect(keptAudiences({ include: ['a', 'b'], exclude: ['c'] }, ['a', 'b', 'c'])).toEqual({ include: ['a', 'b'], exclude: ['c'], gone: 0 });
    expect(keptAudiences({ include: ['a', 'b'], exclude: ['c'], audiencesGone: 1 }, ['a'])).toEqual({ include: ['a'], exclude: [], gone: 3 });
    // Another ad account: none of them can be used.
    expect(keptAudiences({ include: ['a'], exclude: ['c'] }, [])).toEqual({ include: [], exclude: [], gone: 2 });
    expect(keptAudiences({}, ['a'])).toEqual({ include: [], exclude: [], gone: 0 });
  });

  it('says so in the window for as long as some are lost', () => {
    const html = (count: number) => renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{ Ads: { setups: en.Ads.setups } }}><AudiencesGone count={count} /></NextIntlClientProvider>);
    expect(html(0)).toBe('');
    expect(html(2)).toContain('role="alert"');
    expect(html(2)).toContain('2 audiences of that setup are gone');
  });
});

it('takes the chosen Page, and with several logins a lead form ad runs from any connected one', () => {
  const pages = [{ id: '1', name: 'A', connected: true, first: true as const }, { id: '2', name: 'B', connected: true }, { id: '3', name: 'C', connected: false }];
  const of = (chosen: string, multi: boolean, connectedOnly: boolean, list: Parameters<typeof pageChoice>[0] = pages) => pageChoice(list, chosen, { multi, connectedOnly });
  // One login: as before, some kinds always show the connected Page.
  expect(of('3', false, true)).toMatchObject({ pageId: '3', shownPageId: '1', choices: pages, firstLost: false });
  expect(of('', false, false).pageId).toBe('1');
  expect([of('2', true, true), of('3', true, true), of('3', true, false)].map((p) => [p.pageId, p.choices.length])).toEqual([['2', 2], ['1', 2], ['3', 3]]);
  // The first Page is gone at Meta: said, and only what is connected is used.
  expect(of('', true, true, pages.slice(1))).toMatchObject({ pageId: '2', firstLost: true });
  expect(of('', true, true, []).firstLost).toBe(false);
});

it('asks for the Page with several logins and says when the first one is lost; with one login as before', () => {
  const a = { id: '1', name: 'Page A', connected: true, first: true as const }, b = { id: '2', name: 'Page B', connected: true };
  const html = (pages: Parameters<typeof PageField>[0]['pages'], multi: boolean) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ Ads: { create: en.Ads.create } }}>
      <PageField pages={pages} chosen="" multi={multi} connectedOnly onChoose={() => {}} />
    </NextIntlClientProvider>);
  expect(html([a], true)).toBe('');
  const several = html([a, b], true), one = html([a, { ...b, connected: false }], false);
  expect(several).toContain('id="create-ad-page"');
  for (const said of [en.Ads.create.pageLocked, en.Ads.create.firstPageLost]) expect(several).not.toContain(said);
  expect(one).toContain(en.Ads.create.pageLocked);
  expect(html([b], true)).toContain(en.Ads.create.firstPageLost);
  expect(html([b], false)).toBe('');
});
