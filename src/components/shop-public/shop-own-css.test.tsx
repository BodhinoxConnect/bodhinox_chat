import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection, type FieldValues } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const draw = (css: string | null, ownCss?: string, more: FieldValues[] = []) => renderToStaticMarkup(<ShopSectionsView ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
  contact: { phone: null, email: null, address: null, hours: null }, image: () => null, t: ((key: string) => key) as unknown as ShopT, now: 0, ownCss,
} as unknown as SectionContext} sections={[parseSection({
  id: 'blk001', type: 'blocks', settings: {}, style: { css },
  items: [{ kind: 'button', buttonLabel: 'Go', buttonLink: '/all' }, { kind: 'button', buttonLabel: 'Big', buttonLink: '/all', buttonSize: 'large' }, { kind: 'label', text: 'New' }, ...more],
}, 's')]} />);

describe('own CSS on the page', () => {
  it('is one style before the sections, for the class of its section', () => {
    const html = draw('button:hover { opacity: .8 }', 'home');
    expect(html).toMatch(/^<style>\.(own-blk001-[a-z0-9]+)\.\1 \[class\*=shop-button-radius\]\[class\*=font-semibold\]:not\(\[class\*=inline-block\]\):hover\{opacity:0\.8\}<\/style><div/);
    expect(html).toContain(`${/own-blk001-[a-z0-9]+/.exec(html)![0]} isolate`);
  });
  it('finds the buttons of a section and not its labels', () => {
    const buttons = [...draw(null).matchAll(/class="([^"]*)"/g)].map(([, name]) => name)
      .filter((name) => name.includes('shop-button-radius') && name.includes('font-semibold') && !name.includes('inline-block'));
    expect(buttons).toHaveLength(2);
  });
  it('cuts its section off', () => {
    const html = draw('button { color: red; transform: scale(1.05) }', 'home');
    expect(html).toContain('isolate overflow-clip!');
    expect(html).toContain('scale(1.05)');
  });
  // What attacks on it did to prices and search: nothing is drawn there at all now.
  const id = '11111111-1111-4111-8111-111111111111', pic = 'https://a.example/p.jpg';
  const product = { id, slug: 'p', name: 'Product', description: 'About', images: [pic], categoryId: null, variants: [{ id: 'v', options: {}, priceMinor: 100, compareAtMinor: null, inStock: false, available: null }] };
  const one = (section: object, ownCss?: string) => renderToStaticMarkup(<ShopSectionsView ctx={{
    base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [product], bestSellers: [product], categories: [], tree: [], whatsappPhone: '911234567890',
    image: (ref: string | null) => ref, t: ((key: string) => key) as unknown as ShopT, now: 0, ownCss,
  } as unknown as SectionContext} sections={[parseSection({ id: 'abc120', settings: {}, items: [], ...section }, 's')]} />);
  it.each([
    { type: 'blocks', settings: { image: pic }, style: { css: 'h2 { color: #ffffff }' }, items: [{ kind: 'heading', text: 'Hi' }, { kind: 'product', product: id }] },
    { type: 'featured_product', settings: { product: id }, style: { back: 'picture', backImage: pic, overlay: 0, css: 'picture { margin-top: 200px; opacity: .3 }' } },
    { type: 'blocks', style: { css: 'section { line-height: 3 }\nbutton { font-size: 40px; letter-spacing: 5px }' }, items: [{ kind: 'button', buttonLabel: 'Best price' }, { kind: 'search' }] },
    { type: 'blocks', settings: { gap: 'none' }, style: { css: 'picture { transform: scale(1.1) translatey(-10px) }' }, items: [{ kind: 'product', product: id }, { kind: 'image', image: pic, shape: 'portrait' }] },
    { type: 'featured_product', settings: { product: id }, style: { css: 'button { font-size: 40px }' } },
    { type: 'featured_product', settings: { product: id }, style: { css: 'section { background: var(--shop-primary); color: #ffffff }' } },
    { type: 'signup', style: { css: 'p { color: #ffffff }' } },
    { type: 'best_sellers', style: { css: 'section { border: 20px solid #ccc; padding: 0 80px }' } },
  ])('is not drawn beside a price, a search field or a sign-up %#', (section) => expect(one(section, 'home')).toBe(one(section)));
  it('is drawn again once the product is gone', () => {
    const css = 'h2 { color: #123456 }', heading = { kind: 'heading', text: 'Hi' };
    expect(one({ type: 'blocks', style: { css }, items: [heading, { kind: 'product', product: id, hide: 'yes' }] }, 'home')).not.toContain('#123456');
    expect(one({ type: 'blocks', style: { css }, items: [heading] }, 'home')).toContain('#123456');
    expect(one({ type: 'blocks', style: { css }, items: [heading] }, 'cart')).not.toContain('#123456');
  });
  it('changes nothing without CSS, or where none is drawn', () => {
    expect(draw(null, 'home')).toBe(draw(null));
    expect(draw('button { color: red }')).toBe(draw(null));
  });
});
