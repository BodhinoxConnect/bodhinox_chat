import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { DesignExtrasProvider } from './design-context';
import { opensSideCart, QuickViewBody, type QuickProduct } from './quick-view';

const variant = (id: string, Size: string, patch: object = {}) => ({ id, options: { Size }, priceMinor: 10000, compareAtMinor: null, inStock: true, imageIndex: null, available: null, shipsBy: null, ...patch });
const draw = (variants: QuickProduct['variants'], images = ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg'], stockOff = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}>
    <DesignExtrasProvider stockOff={stockOff}><QuickViewBody handle="demo" product={{ name: 'Shirt', images, variants, digital: false }} currency="INR" href="/s/demo/p/shirt" portrait={false} title="name" onClose={() => {}} /></DesignExtrasProvider>
  </NextIntlClientProvider>);

describe('the window of a card', () => {
  it('starts with the first option that can be bought and its photo, and leads to the page', () => {
    const html = draw([variant('a', 'S', { inStock: false }), variant('b', 'L', { imageIndex: 1, compareAtMinor: 20000 })]);
    expect(html).toMatch(/aria-pressed="true"[^>]*>L</);
    expect(html).toContain('aria-label="S, sold out"');
    expect(html).toContain('src="https://cdn.example.test/b.jpg"');
    expect(html).toContain('In stock');
    expect(html).toMatch(/<button type="button" class="[^"]*">Add to cart</);
    expect(html).toContain('href="/s/demo/p/shirt"');
    expect(html).toContain('id="name"');
  });
  it('leaves out the stock where the product page does, but still says sold out', () => {
    expect(draw([variant('a', 'S'), variant('b', 'L')], [], true)).not.toContain('In stock');
    expect(draw([variant('a', 'S', { inStock: false })], [], true)).toContain('role="status">Sold out<');
  });
  it('says in words that nothing is left, and cannot add it', () => {
    const html = draw([variant('a', 'S', { inStock: false }), variant('b', 'L', { inStock: false })], []);
    expect(html).toContain('role="status">Sold out<');
    expect(html).toMatch(/disabled=""[^>]*>Sold out</);
  });
});

describe('adding from the window of a card', () => {
  it('makes room for the side cart only when that opens', () => {
    const withCart = { querySelector: () => ({}) as Element }, without = { querySelector: () => null };
    expect(opensSideCart(undefined, withCart)).toBe(true);
    expect(opensSideCart('count', withCart)).toBe(false);
    expect(opensSideCart(undefined, without)).toBe(false);
  });
});
