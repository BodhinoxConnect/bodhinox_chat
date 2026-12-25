import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { AudiencesGone, keptAudiences } from './create-ad-dialog';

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
