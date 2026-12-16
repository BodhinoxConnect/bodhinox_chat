import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ListPage } from '@/lib/commerce/shop-sections';
import { SHOP_TEMPLATES, type ShopLayout } from '@/lib/commerce/shop-templates';
import { ProductCard, ProductGrid } from './product-card';
import { ProductList, type ListFilters } from './product-list';
import { ShopMissingView } from './shop-missing';

const t = (key: string, values?: Record<string, string | number>) => (values ? `${key} ${Object.values(values).join(' ')}` : key);
const variant = (id: string, priceMinor: number, inStock = true, compareAtMinor: number | null = null) =>
  ({ id, options: { Size: id }, priceMinor, compareAtMinor, inStock, imageIndex: null, available: null, shipsBy: null });
const product = (name: string, variants: PublicProduct['variants']): PublicProduct => ({
  id: name, slug: name.toLowerCase(), name, description: null, disclosure: null, categoryId: null, categoryName: null, categorySlug: null,
  images: ['https://cdn.example.test/a.jpg'], details: [], variants, digital: false, rating: null,
});
const one = product('Soap', [variant('a', 10000, true, 20000)]);
const many = product('Shirt', [variant('S', 10000), variant('L', 20000, false)]);
const gone = product('Hat', [variant('S', 10000, false), variant('L', 20000, false)]);
const products = [one, many, gone];

const base = SHOP_TEMPLATES.wellness.layout;
const CARDS = ['plain', 'bordered', 'overlay', 'row'] as const satisfies readonly ShopLayout['card'][];
const common = { handle: 'demo', products, currency: 'INR', locale: 'en', t, empty: 'nothing here' };
const category: ListFilters = {
  action: '/s/demo/c/soap', sorts: ['featured', 'name'], sort: 'name', price: { min: '5', max: '' }, options: { Size: ['S', 'L'] }, option: 'Size:S',
};
const draw = (list?: ListPage, filters: ListFilters | undefined = category, card: ShopLayout['card'] = 'plain', rest: Partial<typeof common> = {}) =>
  renderToStaticMarkup(<ProductList {...common} {...rest} layout={{ ...base, card }} list={list} filters={filters} total={filters && 3} />);
const count = (html: string, part: string) => html.split(part).length - 1;

describe('a product list without settings of its own', () => {
  // What the pages drew before the settings were there: an old shop must not change.
  const grid = (card: ShopLayout['card']) => (
    <ProductGrid columns={base.columns}>
      {products.map((p) => <ProductCard key={p.id} handle="demo" product={p} currency="INR" layout={{ ...base, card }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />)}
    </ProductGrid>
  );
  const field = 'h-11 rounded-[var(--shop-radius)] border border-black/15 bg-white px-3 text-sm text-black';

  it.each(CARDS)('is the form, the count and the %s cards', (card) => {
    const usual = renderToStaticMarkup(
      <>
        <form method="get" action="/s/demo/c/soap" className="flex flex-wrap items-end gap-2 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-3 ring-1 ring-black/5">
          <label className="flex flex-col gap-1 text-xs">
            {'sortLabel'}
            <select name="sort" defaultValue="name" className={field}><option value="featured">sort.featured</option><option value="name">sort.name</option></select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            {'minPrice'}
            <input name="min" inputMode="numeric" pattern="[0-9]*" defaultValue="5" className={`${field} w-24`} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            {'maxPrice'}
            <input name="max" inputMode="numeric" pattern="[0-9]*" defaultValue="" className={`${field} w-24`} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            {'optionLabel'}
            <select name="option" defaultValue="Size:S" className={field}>
              <option value="">anyOption</option>
              <optgroup label="Size"><option value="Size:S">S</option><option value="Size:L">L</option></optgroup>
            </select>
          </label>
          <button type="submit" className="h-11 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 text-sm font-semibold text-[var(--shop-on-primary)]">
            {'apply'}
          </button>
        </form>
        <p className="text-sm opacity-70" role="status">resultCount 3</p>
        {grid(card)}
      </>);
    expect(draw(undefined, category, card)).toBe(usual);
  });

  it('is only the cards, or the words, on "All products"', () => {
    const all = (rest: Partial<typeof common>) => renderToStaticMarkup(<ProductList {...common} {...rest} layout={base} />);
    expect(all({})).toBe(renderToStaticMarkup(grid(base.card)));
    expect(all({ products: [] })).toBe('<p class="opacity-70">nothing here</p>');
  });

  it.each(['collection', 'search'] as const)('is the sort alone on a %s, with the words of a search kept', (page) => {
    const usual = renderToStaticMarkup(
      <>
        <form method="get" action="/s/demo/x" className="flex flex-wrap items-end gap-2 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-3 ring-1 ring-black/5">
          {page === 'search' && <input type="hidden" name="q" value="neem soap" />}
          <label className="flex flex-col gap-1 text-xs">
            {'sortLabel'}
            <select name="sort" defaultValue="name" className={field}><option value="name">sort.name</option><option value="price_asc">sort.price_asc</option></select>
          </label>
          <button type="submit" className="h-11 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 text-sm font-semibold text-[var(--shop-on-primary)]">
            {'apply'}
          </button>
        </form>
        <p className="text-sm opacity-70" role="status">resultCount 3</p>
        {grid('plain')}
      </>);
    expect(draw(undefined, { action: '/s/demo/x', sorts: ['name', 'price_asc'], sort: 'name', ...(page === 'search' && { hidden: { q: 'neem soap' } }) })).toBe(usual);
  });
});

describe('a product list as the shop set it', () => {
  it('leaves out what is hidden, and the form when nothing is left in it', () => {
    const some = draw({ off: ['price', 'count'] });
    expect(some).toContain('name="sort"');
    expect(some).toContain('name="option"');
    expect(some).not.toContain('name="min"');
    expect(some).not.toContain('role="status"');
    const none = draw({ off: ['sort', 'price', 'option'], filters: 'side' });
    expect(none).not.toContain('<form');
    expect(none).not.toContain('<details');
    expect(none).toContain('resultCount 3');
  });

  it('puts the filters beside the products in the one form, folded on phones unless one is in use', () => {
    const open = draw({ filters: 'side' });
    for (const part of ['<form', 'name="min"', 'name="max"', 'name="sort"', 'name="option"', '<summary']) expect(count(open, part), part).toBe(1);
    expect(open).toContain('<details open=""');
    const idle = draw({ filters: 'side' }, { ...category, price: { min: '', max: '' }, option: '' });
    expect(idle).toContain('<details class=');
    // A filter that is hidden is not in use.
    expect(draw({ filters: 'side', off: ['price', 'option'] })).toContain('<details class=');
  });

  it('follows the number of cards in a row', () => {
    expect(draw({ columns: 5 })).toContain('@5xl:grid-cols-5');
    expect(draw({ phone: 1 })).toContain('"grid grid-cols-1 ');
    expect(draw()).toContain('"grid grid-cols-2 ');
  });

  it('shows the sale badge only when asked to', () => {
    expect(draw({ sale: true })).toContain('card.sale 50');
    expect(draw()).not.toContain('card.sale');
  });

  it.each(CARDS)('puts a button on %s cards: add for one variant, choose for several, none when sold out', (card) => {
    const html = draw({ quick: true }, undefined, card);
    expect(count(html, '<button type="button"')).toBe(1);
    expect(count(html, 'aria-label="card.choose: Shirt"')).toBe(1);
    expect(html).not.toContain('card.choose: Hat');
    expect(count(html, 'href="/s/demo/p/shirt"')).toBe(2);
    // Nothing to press inside a link.
    for (const link of html.match(/<a [\s\S]*?<\/a>/g)!) expect(link).not.toMatch(/<button|<a [\s\S]*<a /);
    expect(draw(undefined, undefined, card)).not.toContain('<button type="button"');
  });
});

describe('options chosen in a window', () => {
  const messages = { ShopPublic: { close: 'Close' } };
  const withView = (card: ShopLayout['card'], list: ListPage = { quick: true }) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <ProductList {...common} layout={{ ...base, card, look: { card: { view: true } } }} list={list} />
    </NextIntlClientProvider>);
  it.each(CARDS)('have a button instead of a link on %s cards, beside the link to the product', (card) => {
    const html = withView(card);
    expect(count(html, 'aria-haspopup="dialog"')).toBe(1);
    expect(html).toContain('aria-label="card.choose: Shirt"');
    expect(count(html, 'href="/s/demo/p/shirt"')).toBe(1);
    // The window is drawn when it is opened.
    expect(html).not.toContain('<dialog');
    for (const link of html.match(/<a [\s\S]*?<\/a>/g)!) expect(link).not.toContain('<button');
  });
  it('change nothing where the cards have no button for options', () => {
    const html = withView('bordered', {});
    expect(html).not.toContain('aria-haspopup');
    expect(html).not.toContain('card.choose');
  });
});

describe('the not-found page of a shop', () => {
  it('leads to the shop, never to the app', () => {
    const html = renderToStaticMarkup(<ShopMissingView base="/s/demo" t={t} />);
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="/s/demo"', 'href="/s/demo/all"']);
    expect(html).toContain('missing.title</h1>');
  });
  it('is only words where the shop is not known', () => {
    expect(renderToStaticMarkup(<ShopMissingView base={null} t={t} />)).not.toContain('<a');
  });
});
