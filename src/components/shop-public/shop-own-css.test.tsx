import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection, takesOwnCss, type FieldValues } from '@/lib/commerce/shop-sections';
import { contrastRatio, resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const draw = (css: string | null, ownCss?: boolean, more: FieldValues[] = []) => renderToStaticMarkup(<ShopSectionsView ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
  contact: { phone: null, email: null, address: null, hours: null }, image: () => null, t: ((key: string) => key) as unknown as ShopT, now: 0, ownCss,
} as unknown as SectionContext} sections={[parseSection({
  id: 'blk001', type: 'blocks', settings: {}, style: { css },
  items: [{ kind: 'button', buttonLabel: 'Go', buttonLink: '/all' }, { kind: 'button', buttonLabel: 'Big', buttonLink: '/all', buttonSize: 'large' }, { kind: 'label', text: 'New' }, ...more],
}, 's')]} />);

describe('own CSS on the page', () => {
  it('is one style before the sections, for the class of its section', () => {
    const html = draw('button:hover { opacity: .8 }', true);
    expect(html).toMatch(/^<style>\.(own-blk001-[a-z0-9]+)\.\1 :is\(\[data-product-card\],[^{]*\{color:var\(--shop-text\)[^{}]*\}\n\.\1\.\1 \[class\*=shop-button-radius\]\[class\*=font-semibold\]:not\(\[class\*=inline-block\]\):not\([^{]*\):hover\{opacity:0\.8\}<\/style><div/);
    expect(html).toContain(`${/own-blk001-[a-z0-9]+/.exec(html)![0]} isolate`);
  });
  it('finds the buttons of a section and not its labels', () => {
    const buttons = [...draw(null).matchAll(/class="([^"]*)"/g)].map(([, name]) => name)
      .filter((name) => name.includes('shop-button-radius') && name.includes('font-semibold') && !name.includes('inline-block'));
    expect(buttons).toHaveLength(2);
  });
  it('cuts its section off, but not one with a search field, where nothing reaches out', () => {
    const css = 'button { color: red; transform: scale(1.05) }';
    expect(draw(css, true)).toContain('isolate overflow-clip!');
    expect(draw(css, true)).toContain('scale(1.05)');
    const open = draw(css, true, [{ kind: 'search' }]);
    expect(open).not.toContain('overflow-clip!');
    expect(open).not.toContain('scale(1.05)');
  });
  it('keeps the price readable on the background it gives', () => {
    const product = { id: '11111111-1111-4111-8111-111111111111', slug: 'p', name: 'Product', description: 'About', images: [], categoryId: null, variants: [{ id: 'v', options: {}, priceMinor: 100, compareAtMinor: null, inStock: false, available: null }] };
    const theme = resolveTheme('wellness', {});
    const featured = (css: string | null, ownCss = true) => renderToStaticMarkup(<ShopSectionsView ctx={{
      base: '/s/demo', handle: 'demo', shopName: 'Demo', theme, currency: 'INR', locale: 'en', products: [product], categories: [], tree: [], whatsappPhone: '911234567890',
      image: () => null, t: ((key: string) => key) as unknown as ShopT, now: 0, ownCss,
    } as unknown as SectionContext} sections={[parseSection({ id: 'fea001', type: 'featured_product', settings: { product: product.id }, style: { css }, items: [] }, 's'), parseSection({ id: 'sig001', type: 'signup', settings: {}, style: { css }, items: [] }, 's')]} />);
    const primary = (html: string) => /--shop-primary:(#[0-9a-f]{6})/.exec(html)?.[1];
    const same = featured('section { background: var(--shop-primary); color: #ffffff }');
    expect(same).toContain(`{background:${theme.colors.primary};color:#ffffff}`);
    expect(contrastRatio(primary(same)!, theme.colors.primary) >= 4.5).toBe(true);
    expect(same.match(/<p data-shop-line="true"/g)).toHaveLength(2);
    // Nothing can be read on both, so the price lies on the shop's own color.
    const mixed = featured('section { background: linear-gradient(#ffffff, #000000) }');
    expect(primary(mixed)).toBeUndefined();
    expect(mixed).toContain(':is([data-product-card],[data-shop-line]){background:var(--shop-surface)}');
    expect(featured('section { background: #000000 }', false)).toBe(featured(null));
    expect(featured(null)).not.toContain('data-shop-line');
  });
  it('changes nothing without CSS, or where none is drawn', () => {
    expect(draw(null, true)).toBe(draw(null));
    expect(draw('button { color: red }')).toBe(draw(null));
    expect(['cart', 'account', 'product', 'home'].map(takesOwnCss)).toEqual([false, false, true, true]);
  });
});
