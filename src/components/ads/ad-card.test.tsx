import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '@app-messages';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { AdCard, budgetStep, steppedBudget } from './ad-card';

describe('daily budget buttons', () => {
  it('steps by 100 in a currency of small units, by 5 elsewhere or when unknown', () => {
    expect(budgetStep('INR')).toBe(100);
    expect(budgetStep('JPY')).toBe(100);
    expect(budgetStep('USD')).toBe(5);
    expect(budgetStep(null)).toBe(5);
  });

  it('never goes below nothing, and an emptied field stays usable', () => {
    expect(steppedBudget('', 100)).toBe('100');
    expect(steppedBudget('.', 5)).toBe('5');
    expect(steppedBudget('12.5', 5)).toBe('17.5');
    expect(steppedBudget('300', -100)).toBe('200');
    expect(steppedBudget('50', -100)).toBe('');
    expect(steppedBudget('', -5)).toBe('');
  });
});

const render = (canMakePicture: boolean) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <ul>
        <AdCard ad={{ primaryText: 'Fresh sweets today', headline: 'Order now', description: '' }} kind="whatsapp" about="sweets"
          shape="square" pageName="Asha Sweets" adAccountId="act_1" currency="INR" canMakePicture={canMakePicture}
          onNoPictures={() => {}} onRun={() => {}} />
      </ul>
    </NextIntlClientProvider>,
  );

describe('AdCard', () => {
  it('offers to make a picture only when the workspace AI can', () => {
    expect(render(true)).toContain(en.Ads.writer.makePicture);
    const without = render(false);
    expect(without).not.toContain(en.Ads.writer.makePicture);
    expect(without).toContain(en.Ads.writer.choosePicture);
  });

  it('offers to run the ad, and says nothing about publishing by itself', () => {
    const text = render(true).replace(/<[^>]*>/g, ' ');
    expect(text).toContain(en.Ads.writer.run);
    expect(text).not.toMatch(/publish/i);
  });
});
