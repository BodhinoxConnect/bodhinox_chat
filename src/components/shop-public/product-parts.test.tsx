import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import en from '../../../messages/en.json';
import { DesignExtrasProvider, type DesignExtras } from './design-context';
import { AddedLine, MostLine, OptionPickers, PriceLine, StockLine } from './product-parts';

const variant = (patch: object = {}): PublicProduct['variants'][number] => ({ id: 'a', options: {}, priceMinor: 8000, compareAtMinor: 10000, inStock: true, imageIndex: null, available: 4, shipsBy: null, ...patch });
const draw = (prices: DesignExtras['prices'], part: React.ReactNode, rest: Partial<DesignExtras> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}><DesignExtrasProvider prices={prices} {...rest}>{part}</DesignExtrasProvider></NextIntlClientProvider>);
const money = (minor: number) => String(minor / 100);

describe('what Add to cart did', () => {
  it('is said as it was: added, or nothing because the cart has all of them', () => {
    const line = (result: Parameters<typeof AddedLine>[0]['result']) => draw(undefined, <AddedLine handle="demo" result={result} />);
    expect(line(null)).toBe('');
    expect(line('added')).toContain('Added to your cart.');
    expect(line('full')).toContain('Nothing was added');
    expect(line('full')).toContain('href="/s/demo/cart"');
  });
  it('is announced once where it is written twice', () => {
    for (const result of ['added', 'full'] as const) {
      const twice = draw(undefined, <><AddedLine handle="demo" result={result} /><AddedLine handle="demo" result={result} quiet /></>);
      expect(twice.split('role="status"').length - 1).toBe(1);
      expect(twice.split('View cart').length - 1).toBe(2);
    }
  });
});

describe('the options of a product', () => {
  const product = { images: [], variants: [variant({ id: 'a', options: { Size: 'S', Color: 'Red' } }), variant({ id: 'b', options: { Size: 'M', Color: 'Red' }, inStock: false }), variant({ id: 'c', options: { Size: 'L', Color: 'Blue' } }), variant({ id: 'd', options: { Size: 'XL', Color: 'Blue' }, inStock: false })] };
  const circles = { on: true, settings: {}, items: [] };
  const options = (rest: Partial<DesignExtras>, withCircles = false) => draw(undefined, <OptionPickers product={product} names={['Size', 'Color']} picked={{ Size: 'S', Color: 'Red' }} onPick={() => {}} circles={withCircles ? circles : undefined} />, rest);
  it('are buttons unless the shop asks for lists', () => {
    expect(options({})).not.toContain('<select');
    expect(options({}).split('<button').length - 1).toBe(6);
  });
  it('are open when another variant in stock has them, and closed when nothing can be bought', () => {
    const button = (value: string) => new RegExp(`<button[^>]*>${value}</button>`).exec(options({}))![0];
    expect(button('L')).not.toMatch(/disabled=""|aria-disabled|line-through/);
    expect(button('Blue')).not.toMatch(/disabled=""|aria-disabled|line-through/);
    expect(button('XL')).toMatch(/ disabled="".*line-through/);
    expect(options({}, true)).toMatch(/<button(?![^>]* disabled="")[^>]*aria-label="Blue"/);
  });
  it('are lists with a name, the one that is chosen, and in words what cannot be bought', () => {
    const html = options({ optionLook: 'list' });
    expect(html).not.toContain('<button');
    for (const name of ['Size', 'Color']) expect(html).toMatch(new RegExp(`<label for="([^"]+)"[^>]*>${name}</label><select id="\\1"`));
    expect(html).toContain('<option value="S" selected="">S</option>');
    // Sold out can be picked, so "Notify me" can be reached; what cannot be bought with any other pick cannot.
    expect(html).toContain('<option value="M">M, sold out</option>');
    expect(html).toContain('<option value="L">L</option>');
    expect(html).toContain('<option value="XL" disabled="">XL, not available</option>');
  });
  it('keep colors as circles', () => {
    const html = options({ optionLook: 'list' }, true);
    expect(html.split('<select').length - 1).toBe(1);
    expect(html).toContain('aria-label="Red"');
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

describe('words the shop chose at the price', () => {
  it('say that little is left without the number', () => {
    const few = draw({ few: true }, <><StockLine variant={variant({ available: 3 })} /><MostLine variant={variant({ available: 3 })} qty={3} cap={3} /></>);
    expect(few).toContain('Only a few left');
    expect(few).not.toContain('3');
  });
  it('put the old price first', () => {
    const line = (oldFirst?: true) => draw({ oldFirst }, <PriceLine variant={variant({ priceMinor: 100, compareAtMinor: 200 })} money={String} />);
    expect(line()).toMatch(/>100<[^]*>200</);
    expect(line(true)).toMatch(/>200<[^]*>100</);
  });
});
