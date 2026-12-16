import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import en from '../../../messages/en.json';
import { DesignExtrasProvider, type DesignExtras } from './design-context';
import { AddedLine, MostLine, PriceLine, StockLine } from './product-parts';

const variant = (patch: object = {}): PublicProduct['variants'][number] => ({ id: 'a', options: {}, priceMinor: 8000, compareAtMinor: 10000, inStock: true, imageIndex: null, available: 4, shipsBy: null, ...patch });
const draw = (prices: DesignExtras['prices'], part: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}><DesignExtrasProvider prices={prices}>{part}</DesignExtrasProvider></NextIntlClientProvider>);
const money = (minor: number) => String(minor / 100);

describe('what Add to cart did', () => {
  it('is said as it was: added, or nothing because the cart has all of them', () => {
    const line = (result: Parameters<typeof AddedLine>[0]['result']) => draw(undefined, <AddedLine handle="demo" result={result} />);
    expect(line(null)).toBe('');
    expect(line('added')).toContain('Added to your cart.');
    expect(line('full')).toContain('Nothing was added');
    expect(line('full')).toContain('href="/s/demo/cart"');
  });
});

describe('what stands at the price', () => {
  it('is the discount in percent where the shop asks for it and there is one', () => {
    expect(draw({ percent: true }, <PriceLine variant={variant()} money={money} />)).toContain('>20% off<');
    expect(draw(undefined, <PriceLine variant={variant()} money={money} />)).not.toContain('%');
    for (const compareAtMinor of [null, 8000, 7000]) expect(draw({ percent: true }, <PriceLine variant={variant({ compareAtMinor })} money={money} />)).not.toContain('%');
  });
  it('is how many are left from the number the shop chose, and never with 0', () => {
    const line = (prices: DesignExtras['prices'], available: number) => draw(prices, <StockLine variant={variant({ available })} />);
    const most = (prices: DesignExtras['prices'], cap: number) => draw(prices, <MostLine variant={variant({ available: cap })} qty={cap} cap={cap} />);
    expect([most(undefined, 12), most({ lowStock: 12 }, 12), most({ lowStock: 5 }, 12), most({ lowStock: 0 }, 1)].map((html) => /\d+ left/.test(html))).toEqual([true, true, false, false]);
    expect(most({ lowStock: 0 }, 1)).toContain('all we have');
    expect([line(undefined, 5), line(undefined, 6), line({ lowStock: 8 }, 8), line({ lowStock: 0 }, 1)].map((html) => /Only/.test(html))).toEqual([true, false, true, false]);
  });
});
