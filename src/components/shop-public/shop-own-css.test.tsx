import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection, takesOwnCss } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const draw = (css: string | null, ownCss?: boolean) => renderToStaticMarkup(<ShopSectionsView ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
  contact: { phone: null, email: null, address: null, hours: null }, image: () => null, t: ((key: string) => key) as unknown as ShopT, now: 0, ownCss,
} as unknown as SectionContext} sections={[parseSection({
  id: 'blk001', type: 'blocks', settings: {}, style: { css },
  items: [{ kind: 'button', buttonLabel: 'Go', buttonLink: '/all' }, { kind: 'button', buttonLabel: 'Big', buttonLink: '/all', buttonSize: 'large' }, { kind: 'label', text: 'New' }],
}, 's')]} />);

describe('own CSS on the page', () => {
  it('is one style before the sections, for the class of its section', () => {
    const html = draw('button:hover { opacity: .8 }', true);
    expect(html).toMatch(/^<style>\.(own-blk001-[a-z0-9]+)\.\1 \[class\*=shop-button-radius\]\[class\*=font-semibold\]:not\(\[class\*=inline-block\]\):hover\{opacity:0\.8\}<\/style><div/);
    expect(html).toContain(`${/own-blk001-[a-z0-9]+/.exec(html)![0]}"`);
  });
  it('finds the buttons of a section and not its labels', () => {
    const buttons = [...draw(null).matchAll(/class="([^"]*)"/g)].map(([, name]) => name)
      .filter((name) => name.includes('shop-button-radius') && name.includes('font-semibold') && !name.includes('inline-block'));
    expect(buttons).toHaveLength(2);
  });
  it('changes nothing without CSS, or where none is drawn', () => {
    expect(draw(null, true)).toBe(draw(null));
    expect(draw('button { color: red }')).toBe(draw(null));
    expect(['cart', 'account', 'product', 'home'].map(takesOwnCss)).toEqual([false, false, true, true]);
  });
});
