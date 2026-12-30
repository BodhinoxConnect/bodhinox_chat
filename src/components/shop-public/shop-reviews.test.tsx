import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ShopReviews } from '@/lib/commerce/review-data';
import { parseSection, parseShopContent, reviewsKey, type FieldValues } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import { ReviewsBlock } from './product-extras';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const ID = '11111111-1111-4111-8111-111111111111';
const review = (rating: number, body: string | null, reviewer: string | null = 'R.') => ({ rating, body, reviewer, date: '2026-11-29T20:21:35.305Z', product: { name: 'Silk <Saree>', address: 'silk-saree' } });
const read: ShopReviews = { summary: { average: 4.6, count: 128 }, latest: [review(5, null), review(5, 'She loved it.'), review(4, 'Fine weave.', null)] };
const draw = (section: Record<string, unknown>, reviews: Record<string, ShopReviews> | undefined, preview = false) => {
  const ctx: SectionContext = {
    base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null, reviews, preview,
    image: () => null, t: ((key: string, values?: object) => key + (values ? JSON.stringify(values) : '')) as unknown as ShopT, timeZone: 'UTC',
  };
  return renderToStaticMarkup(<ShopSectionsView sections={[parseSection({ id: 'rev001', items: [], settings: {}, ...section }, 's')]} ctx={ctx} />);
};
const section = (settings: FieldValues = {}) => ({ type: 'shop_reviews', settings });
const block = (more: FieldValues = {}) => ({ type: 'blocks', items: [{ kind: 'reviews', ...more }] });
const all = { [reviewsKey({})]: read };

describe('the reviews buyers wrote', () => {
  it('say so when the shop imported them, here and on the product page', () => {
    const imported = { ...review(5, 'From a file.'), imported: true as const };
    const some = { [reviewsKey({})]: { ...read, someImported: true as const, latest: [imported, review(4, 'Bought here.')] } };
    for (const html of [draw(section(), some), draw(block(), some)]) {
      expect(html.split('reviews.imported')).toHaveLength(2);
      expect(html.split('reviews.someImported')).toHaveLength(2);
      expect(html.indexOf('From a file.')).toBeLessThan(html.indexOf('reviews.imported'));
      expect(html.indexOf('reviews.imported')).toBeLessThan(html.indexOf('Bought here.'));
    }
    const page = renderToStaticMarkup(<ReviewsBlock reviews={{ summary: read.summary, fromOrders: null, latest: [imported, review(4, '<b>Bought</b>')] }} locale="en" timeZone="UTC"
      t={((key: string) => key) as unknown as ShopT} />);
    expect(page).toContain('R. · reviews.imported');
    expect(page).toContain('reviews.someImported</p>');
    expect(draw(section(), all)).not.toContain('reviews.someImported');
    expect(page.split('reviews.imported')).toHaveLength(2);
    expect(page).toContain('&lt;b&gt;Bought&lt;/b&gt;');
  });

  it('are shown with their stars, words, day and product, as plain text', () => {
    for (const html of [draw(section(), all), draw(block(), all)]) {
      for (const part of ['She loved it.', '>R.<', 'Nov 29, 2026', 'href="/s/demo/p/silk-saree"', 'Silk &lt;Saree&gt;', 'reviews.count{&quot;count&quot;:128}', 'reviews.customer']) expect(html).toContain(part);
      expect(html.split('<figure').length - 1).toBe(3);
    }
  });
  it('are nothing on the shop without one: no title, no box and no made-up words', () => {
    const none = { [reviewsKey({})]: { summary: null, latest: [] } };
    for (const found of [undefined, none]) {
      expect(draw(section(), found)).not.toContain('reviews.title');
      for (const html of [draw(section(), found), draw(block(), found)]) { expect(html).not.toContain('sample.'); expect(html).not.toContain('★'); }
    }
  });
  it('are examples that say so in the builder only', () => expect(draw(section(), undefined, true)).toContain('sample.review'));
  it('leave out what is switched off, and show as many as asked', () => {
    const html = draw(section({ reviewAverage: 'no', reviewProduct: 'no', reviewCount: 2 }), all);
    expect(html).not.toContain('reviews.count');
    expect(html).not.toContain('silk-saree');
    expect(html.split('<figure').length - 1).toBe(2);
  });
  it('are one with words when it is shown large', () => {
    const html = draw(section({ reviewLook: 'large' }), all);
    expect(html.split('<figure').length - 1).toBe(1);
    expect(html).toContain('She loved it.');
  });
  it('are read once for the same order and place, and a collection wins over a category', () => {
    expect(reviewsKey({ reviewCount: 12, reviewLook: 'large' })).toBe(reviewsKey({ reviewOrder: 'newest' }));
    expect(reviewsKey({ collection: ID, category: 'x' })).toBe(reviewsKey({ collection: ID }));
    expect(new Set(([{}, { reviewOrder: 'best' }, { category: ID }, { collection: ID }] as FieldValues[]).map(reviewsKey)).size).toBe(4);
  });
  it('count with the product lists of a page', () => {
    const page = (kind: string) => ({ sections: [{ id: 'blk001', type: 'blocks', settings: {}, items: Array.from({ length: 7 }, (_, i) => ({ kind: i ? kind : 'products' })) }, { id: 'blk002', type: 'blocks', settings: {}, items: Array.from({ length: 6 }, () => ({ kind })) }] });
    expect(() => parseShopContent(page('reviews'))).toThrow();
    expect(() => parseShopContent(page('heading'))).not.toThrow();
  });
  it('refuse what is not one of the choices, with its path', () => {
    for (const [key, value] of [['reviewOrder', 'worst'], ['reviewCount', 13], ['category', 'x'], ['reviewLook', 'grid']]) {
      let field = '';
      try { parseSection({ id: 'rev001', ...section({ [key]: value }) }, 's'); } catch (error) { ({ field } = error as { field: string }); }
      expect(field).toBe(`s.settings.${key}`);
    }
  });
});
