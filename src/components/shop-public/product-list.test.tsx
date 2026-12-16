import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ListPage } from '@/lib/commerce/shop-sections';
import { SHOP_TEMPLATES, type ShopLayout } from '@/lib/commerce/shop-templates';
import { ProductCard, ProductGrid } from './product-card';
import { TogetherBlock } from './product-extras';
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
// The quick add button has words of its own, so a list is drawn inside the shop's translations.
const draw = (list?: ListPage, filters: ListFilters | undefined = category, card: ShopLayout['card'] = 'plain', rest: Partial<typeof common> = {}) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: { buy: { allInCart: 'All in cart' } } }}><ProductList {...common} {...rest} layout={{ ...base, card }} list={list} filters={filters} total={filters && 3} /></NextIntlClientProvider>);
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

describe('photos that are swiped on cards', () => {
  const photos = ['a', 'b', 'c'].map((name) => `https://cdn.example.test/${name}.jpg`);
  const withPhotos = (card: ShopLayout['card'], images: string[], swipe?: true) => renderToStaticMarkup(
    <ProductCard handle="demo" product={{ ...one, images }} currency="INR" layout={{ ...base, card, ...(swipe && { look: { card: { swipe } } }) }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />);
  it.each(['plain', 'bordered'] as const)('are all in the %s card, the later ones for phones alone and without words of their own', (card) => {
    const html = withPhotos(card, photos, true);
    expect(count(html, '<img')).toBe(3);
    expect(count(html, 'loading="lazy"')).toBe(3);
    expect(count(html, '@2xl:hidden"/>')).toBe(2);
    expect(count(html, 'alt="Soap"')).toBe(1);
    expect(count(html, 'alt=""')).toBe(2);
    expect(html).toContain('1 / 3');
  });
  it('change nothing for one photo, for the other looks, and while they are off', () => {
    for (const card of CARDS) expect(withPhotos(card, photos.slice(0, 1), true)).toBe(withPhotos(card, photos.slice(0, 1)));
    for (const card of ['overlay', 'row'] as const) expect(withPhotos(card, photos, true)).toBe(withPhotos(card, photos));
    expect(count(withPhotos('plain', photos), '<img')).toBe(1);
  });
});

describe('the stars of a card', () => {
  it('stand without the number of reviews where the shop leaves it out', () => {
    const rated = { ...one, rating: { average: 4.5, count: 12 } };
    const stars = (noCount?: true) => renderToStaticMarkup(<ProductCard handle="demo" product={rated} currency="INR" layout={{ ...base, ...(noCount && { look: { noCount } }) }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />);
    expect(stars()).toContain('(12)');
    expect(stars(true)).not.toContain('12');
    expect(stars(true)).toContain('aria-label="4.5/5"');
  });
});

describe('the products under a product', () => {
  type Look = NonNullable<NonNullable<Parameters<typeof TogetherBlock>[0]['layout']['look']>['together']>;
  const block = (together?: Look, related = false) => renderToStaticMarkup(
    <TogetherBlock products={products} related={related} handle="demo" currency="INR" layout={{ ...base, ...(together && { look: { together } }) }} locale="en" t={t} />);
  it('are all that were found, under the words that fit them', () => {
    expect(count(block(), 'data-product-card')).toBe(3);
    expect(block()).toContain('>boughtTogether</h2>');
    expect(block(undefined, true)).toContain('>related</h2>');
  });
  it('are fewer, of another width and under other words where the shop says so', () => {
    const html = block({ count: '2', columns: '4', title: 'with' });
    expect(count(html, 'data-product-card')).toBe(2);
    expect(html).toContain('@5xl:grid-cols-4');
    expect(html).toContain('>together.with</h2>');
    expect(block({ view: 'slider' })).toContain('role="group"');
    expect(block()).not.toContain('role="group"');
    expect(block({ title: 'like' })).toContain('>related</h2>');
    expect(block({ count: '1' }, true)).toContain('>related</h2>');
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

describe('the finer design of cards and lists', () => {
  type Look = NonNullable<Parameters<typeof ProductList>[0]['layout']['look']>;
  const withLook = (look: Look, card: ShopLayout['card'] = 'plain', list: ListPage = {}, filters?: ListFilters) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: { buy: { allInCart: 'x' }, priceWords: { old: 'Old price', now: 'Price now' } } }}><ProductList {...common} layout={{ ...base, card, look }} list={list} filters={filters} /></NextIntlClientProvider>);
  it.each(CARDS)('gives the button of %s cards its own colors, and takes it from phones', (card) => {
    const html = withLook({ card: { button: 'show', buttonFill: '#ffee00', buttonPhone: 'hide' } }, card, { quick: true });
    expect(count(html, '--shop-main-fill:#ffee00')).toBe(2);
    expect(count(html, '--shop-on-primary:#000000')).toBe(2);
    expect(html).toContain('contents @max-2xl/shop:hidden');
  });
  it('puts the old price first when asked to', () => {
    expect(withLook({})).toMatch(/100[^<]*<\/span><s/);
    expect(withLook({ oldFirst: true })).toMatch(/Old price <\/span>[^<]*200[^<]*<\/s><span[^>]*><span class="sr-only">Price now /);
  });
  it('sets the room between the cards and around them', () => {
    const html = withLook({ card: { across: 24, down: 0, around: 40 } });
    expect(html).toContain('column-gap:min(24px, 5cqw);row-gap:min(0px, 10cqw)');
    expect(html).toContain('padding:min(40px, 12cqw) min(40px, 3cqw + max(0px, 100cqw - 48rem))');
  });
  it('shows each filter in use as a link to the list without it', () => {
    const html = withLook({ chips: true }, 'plain', {}, { ...category, hidden: { q: 'a b' } });
    expect(html).toContain('aria-label="filters.remove minPrice: 5"');
    expect(html).toContain('href="/s/demo/c/soap?q=a+b&amp;sort=name&amp;option=Size%3AS"');
    expect(html).toContain('href="/s/demo/c/soap?q=a+b&amp;sort=name&amp;min=5"');
    // A filter the shop hides is not in use, and without the setting there are none.
    expect(count(withLook({ chips: true }, 'plain', { off: ['price'] }, category), 'filters.remove')).toBe(1);
    expect(withLook({}, 'plain', {}, category)).not.toContain('filters.remove');
  });
  it('draws the colors as on the page, or as the photos of the variants', () => {
    const red = { ...one, variants: [{ ...variant('a', 1), options: { Color: 'Red' }, imageIndex: 0 }, { ...variant('b', 1), options: { Color: 'Blue' } }] };
    const colors = (dots?: 'same' | 'photo') => renderToStaticMarkup(<ProductCard handle="demo" product={red} currency="INR" layout={{ ...base, card: 'plain', look: { card: { parts: ['name', 'colors'], dots } } }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />);
    expect(count(colors(), 'size-4 rounded-full')).toBe(2);
    expect(count(colors('same'), '--shop-circle-corners')).toBe(2);
    expect(count(colors('photo'), '<img')).toBe(2);
  });
  it('lets a mouse go through the photos too, without a button in the link', () => {
    const html = renderToStaticMarkup(<ProductCard handle="demo" product={{ ...one, images: ['https://a.example/1.jpg', 'https://a.example/2.jpg'] }} currency="INR" layout={{ ...base, card: 'plain', look: { card: { swipe: true, swipeWide: true } } }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />);
    expect(html).not.toContain('@2xl:hidden');
    expect(count(html, '<span aria-hidden="true" class="absolute top-1/2')).toBe(2);
    expect(html).not.toContain('<button');
  });
  it('shows the whole photo on a quiet color, except behind words', () => {
    const photo = (card: ShopLayout['card']) => withLook({ card: { fit: 'whole' } }, card);
    for (const card of ['plain', 'bordered', 'row'] as const) { expect(photo(card)).toContain('object-contain'); expect(photo(card)).not.toMatch(/object-cover|bg-black\/5/); }
    expect(photo('overlay')).toBe(withLook({}, 'overlay'));
  });
  it('draws stars with edges, or one with the number', () => {
    const rated = { ...one, rating: { average: 4.5, count: 12 } };
    const stars = (look: 'outline' | 'single') => renderToStaticMarkup(<ProductCard handle="demo" product={rated} currency="INR" layout={{ ...base, look: { stars: look } }} locale="en" labels={{ soldOut: 'soldOut', from: 'from' }} />);
    expect(stars('outline')).toContain('☆☆☆☆☆');
    expect(stars('single')).toMatch(/aria-label="4.5\/5"[^]*>★<[^]*>4.5</);
  });
});

describe('colors in the filter', () => {
  const circles = (on: boolean, settings = {}) => ({ on, settings, items: [{ name: 'House red', color: '#aa1122' }] });
  const filters: ListFilters = { ...category, options: { Color: ['Maroon', 'House red', 'Zzyx'], Size: ['S'] }, option: 'Color:Maroon' };
  const page = (more: object, with_: ListFilters = filters) => renderToStaticMarkup(<ProductList {...common} products={[]} layout={base} filters={with_} {...more} />);
  it('are circles beside the names, with one button to choose for each value', () => {
    const html = page({ circles: circles(true) });
    expect(html).not.toContain('<select name="option"');
    expect(count(html, 'type="radio"')).toBe(5);
    expect(count(html, 'size-8')).toBe(2);
    expect(html).toContain('background:#aa1122');
    for (const name of ['Maroon', 'House red', 'Zzyx', 'S']) expect(html).toContain(`>${name}</span></label>`);
    const chosen = html.match(/<input[^>]*checked=""[^>]*>/)![0];
    for (const part of ['data-now="true"', 'name="option"', 'value="Color:Maroon"']) expect(chosen).toContain(part);
    expect(count(html, 'checked=""')).toBe(1);
    expect(count(html, 'min-h-11 cursor-pointer')).toBe(5);
  });
  it('know the shop\'s own word for the option', () => {
    const own = { ...filters, options: { Dye: ['Maroon'] }, option: '' };
    expect(page({ circles: circles(true) }, own)).toContain('<select name="option"');
    expect(page({ circles: circles(true, { option: 'Dye' }) }, own)).toContain('size-8');
  });
  it('change nothing where circles are off, or no color is known', () => {
    expect(page({ circles: circles(false) })).toBe(page({}));
    expect(page({ circles: circles(true) }, category)).toBe(page({}, category));
  });
});
