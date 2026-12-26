import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSection, type FieldValues } from '@/lib/commerce/shop-sections';
import { resolveTheme } from '@/lib/commerce/shop-templates';
import { tabsOf, withTabs } from '@/components/commerce/store-site/builder-tabs';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { Blocks } from './shop-section-blocks';
import { nextTab } from './shop-tabs';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const section = (items: FieldValues[]) => parseSection({ id: 'blk001', type: 'blocks', settings: {}, items }, 's');
const draw = (item: FieldValues, preview = false) => renderToStaticMarkup(<Blocks s={section([{ kind: 'tabs', ...item }])} ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
  contact: { phone: null, email: null, address: null, hours: null }, image: () => null, t: ((key: string) => key) as unknown as ShopT, now: 0, preview,
} as unknown as SectionContext} />);
const count = (html: string, part: string) => html.split(part).length - 1;

describe('the tabs block', () => {
  it('keeps up to six titles with their words, and only what was written', () => {
    expect(section([{ kind: 'tabs', tab1: 'Care', tabText1: 'Wash **cold**', tab7: 'x' }]).items).toEqual([{ kind: 'tabs', tab1: 'Care', tabText1: 'Wash **cold**' }]);
    expect(() => section([{ kind: 'tabs', tab1: 'x'.repeat(41) }])).toThrow();
  });
  it('draws a tab for wide screens and a row for phones, with the first one open on both', () => {
    const html = draw({ tab1: 'Care', tabText1: 'Wash **cold**', tab2: 'Size', tabText2: 'Fits all' });
    expect(count(html, 'role="tab"')).toBe(2);
    expect(count(html, 'role="tabpanel"')).toBe(2);
    expect(count(html, 'aria-selected="true"')).toBe(1);
    expect(count(html, 'aria-expanded="true"')).toBe(1);
    expect(html).toContain('<strong>cold</strong>');
    // Every panel is named by a tab that is there.
    for (const [, id] of html.matchAll(/aria-labelledby="([^"]+)"/g)) expect(html).toContain(`id="${id}"`);
  });
  it('leaves out a tab without a title or words, and is not there without any', () => {
    expect(count(draw({ tab1: 'Care', tabText1: 'Cold', tab2: 'Size', tabText3: 'Alone' }), 'role="tab"')).toBe(1);
    expect(draw({ tab1: 'Care' })).toBe('');
  });
  it('shows two to begin with in the builder, where titles are typed on the page', () => {
    const html = draw({}, true);
    expect(count(html, 'role="tab"')).toBe(2);
    expect(html).toContain('sample.tab');
    expect(html).not.toContain('<button');
    expect(html).toContain('data-preview-control');
  });
  it('follows the keys of the usual tab pattern', () => {
    expect([nextTab('ArrowRight', 2, 3), nextTab('ArrowLeft', 0, 3), nextTab('Home', 2, 3), nextTab('End', 0, 3), nextTab('Enter', 0, 3)]).toEqual([0, 2, 0, 2, null]);
  });
});

describe('the list of tabs in the builder', () => {
  const values: FieldValues = { kind: 'tabs', tab1: 'A', tabText1: 'a', tab3: 'C', pad: 8 };
  it('is read with its gaps and written back as it was', () => {
    expect(tabsOf(values)).toEqual([['A', 'a'], [null, null], ['C', null]]);
    expect(section([withTabs(values, tabsOf(values))]).items).toEqual(section([values]).items);
  });
  it('closes the gap of a removed tab and keeps the design', () =>
    expect(section([withTabs(values, tabsOf(values).filter((_, i) => i !== 0))]).items).toEqual([{ kind: 'tabs', tab2: 'C', pad: 8 }]));
});
