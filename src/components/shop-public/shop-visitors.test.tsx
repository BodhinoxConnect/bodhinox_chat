import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';
import { visitHere } from './shop-visitors';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const banner = (id: string, heading: string, more = {}) => parseSection({ id, type: 'banner', settings: { heading }, items: [], ...more }, 's');
const draw = (sections: ReturnType<typeof banner>[], preview = false) => {
  const ctx: SectionContext = {
    base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null, preview, visitorWords: [],
    image: () => null, t: ((key: string) => key) as unknown as ShopT,
  };
  return renderToStaticMarkup(<ShopSectionsView sections={sections} ctx={ctx} title="Demo" />);
};
const aimed = { visitors: { from: ['google'] } };

describe('a section for some visitors', () => {
  it('is not in what the server draws, and the rest is as if it was not there', () => {
    expect(draw([banner('ban001', 'For Google', aimed), banner('ban002', 'For all')])).toBe(draw([banner('ban002', 'For all')]));
  });
  it('is in the builder, but never has the main heading of the page', () => {
    const html = draw([banner('ban001', 'For Google', aimed), banner('ban002', 'For all')], true);
    expect(html).toContain('data-section="ban001"');
    expect(html).toMatch(/<h1[^>]*>(<[^>]+>)*For all/);
  });
});

describe('the visit', () => {
  const kept = new Map<string, string>();
  const arrive = (search: string, referrer: string, blocked = false) => {
    vi.stubGlobal('document', { referrer });
    const no = () => { throw new Error('blocked'); };
    vi.stubGlobal('window', { location: { search }, sessionStorage: blocked ? { getItem: no, setItem: no } : { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) } });
  };
  afterEach(() => { vi.unstubAllGlobals(); kept.clear(); });

  it('is worked out once for a shop and keeps nothing but what matched', () => {
    arrive('?utm_source=ig&utm_campaign=unknown&gclid=1', 'https://www.google.com/search?q=private');
    const visit = visitHere('one', ['diwali']);
    expect(visit).toEqual({ from: ['instagram', 'google'], words: [] });
    expect([...kept.values()].join()).not.toMatch(/unknown|private|gclid/);
    arrive('', '');
    expect(visitHere('one', ['diwali'])).toBe(visit);
  });
  it('goes on in the tab, and does without storage', () => {
    kept.set('bodhinox-visit:two', JSON.stringify({ from: ['youtube', 'nowhere'], words: ['diwali', 3] }));
    arrive('', 'https://shop.example/s/two');
    expect(visitHere('two', [])).toEqual({ from: ['youtube'], words: ['diwali'] });
    kept.set('bodhinox-visit:three', 'null');
    expect(visitHere('three', [])).toEqual({ from: [], words: [] });
    arrive('?utm_source=wa', '', true);
    expect(visitHere('four', [])).toEqual({ from: ['whatsapp'], words: [] });
  });
});
