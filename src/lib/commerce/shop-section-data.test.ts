import { describe, expect, it } from 'vitest';
import { tabAfter } from '@/components/shop-public/shop-sections-tabs';
import { formIds, postsKey } from './shop-section-data';
import { bentoSpan, EDGE_DEPTH, edgeClip, edgeRoom } from './shop-section-edges';
import { MODULE_SPECS, newSection, parseSection, SECTION_SPECS } from './shop-sections';

const ID = '11111111-1111-4111-8111-111111111111';

describe('what the form and article sections read', () => {
  it('collects the forms of form sections and form blocks, once each', () => {
    const sections: Parameters<typeof formIds>[0] = [
      { type: 'form' as const, settings: { form: ID }, items: [] },
      { type: 'form' as const, settings: { form: null }, items: [] },
      { type: 'blocks' as const, settings: {}, items: [{ kind: 'form', form: ID }, { kind: 'heading', form: 'x' }] },
      { type: 'text' as const, settings: { form: 'x' }, items: [] },
    ];
    expect(formIds(sections)).toEqual([ID]);
  });
  it('reads articles once for each tag and number', () => {
    expect(postsKey({ tag: ' News ', postCount: 4 })).toBe('4 news');
    expect(postsKey({})).toBe('3 ');
    expect(postsKey({ postCount: 99 })).toBe('12 ');
  });
});

describe('shaped edges', () => {
  it('draws nothing for straight edges', () => {
    expect(edgeClip(undefined)).toBeUndefined();
    expect(edgeClip({ edgeTop: 'straight' })).toBeUndefined();
    expect(edgeRoom('straight')).toBe(0);
    expect(edgeRoom('wave')).toBe(EDGE_DEPTH);
  });
  it('cuts a slant both ways', () => {
    expect(edgeClip({ edgeTop: 'slant' })?.clipPath).toBe(`polygon(0% ${EDGE_DEPTH}px, 100% 0%, 100% 100%, 0% 100%)`);
    expect(edgeClip({ edgeBottom: 'slant_back' })?.clipPath).toBe(`polygon(0% 0%, 100% 0%, 100% 100%, 0% calc(100% - ${EDGE_DEPTH}px))`);
  });
});

describe('uneven tiles', () => {
  const spans = (count: number) => Array.from({ length: count }, (_, i) => bentoSpan(i, count));
  it('fills full rows for any number', () => {
    expect(spans(1)).toEqual(['full']);
    expect(spans(2)).toEqual(['wide', 'wide']);
    expect(spans(3)).toEqual(['wide', 'one', 'one']);
    expect(spans(4)).toEqual(['one', 'one', 'one', 'one']);
    expect(spans(5)).toEqual(['big', 'one', 'one', 'one', 'one']);
    expect(spans(7)).toEqual(['big', 'one', 'one', 'one', 'one', 'wide', 'wide']);
  });
});

describe('the tab keys', () => {
  it('goes round, and follows the reading direction', () => {
    expect(tabAfter('ArrowRight', 2, 3)).toBe(0);
    expect(tabAfter('ArrowLeft', 0, 3)).toBe(2);
    expect(tabAfter('ArrowRight', 0, 3, true)).toBe(2);
    expect(tabAfter('End', 0, 3)).toBe(2);
    expect(tabAfter('Enter', 0, 3)).toBeNull();
  });
});

describe('the new sections and fields', () => {
  it('reads a stored section back, and refuses a form that is not an id', () => {
    expect(parseSection({ ...newSection('text', 'sec1x'), style: { edgeTop: 'wave', edgeBottom: 'straight' } }, 's').style).toEqual({ edgeTop: 'wave' });
    for (const type of ['form', 'blog_posts', 'quick_order', 'content_tabs', 'branches'] as const) expect(parseSection(newSection(type, 'sec1x'), 's')).toEqual(newSection(type, 'sec1x'));
    expect(parseSection({ id: 'sec1x', type: 'form', settings: { form: ID.toUpperCase() } }, 's').settings.form).toBe(ID);
    expect(() => parseSection({ id: 'sec1x', type: 'form', settings: { form: 'contact' } }, 's')).toThrow();
  });
  it('stores nothing for the new choices until one is made', () => {
    expect(newSection('product_grid', 'sec1x').settings).not.toHaveProperty('promoImage');
    expect(newSection('gallery', 'sec1x').settings).not.toHaveProperty('arrange');
    expect(newSection('featured_product', 'sec1x').settings).not.toHaveProperty('buyHere');
    expect(newSection('slideshow', 'sec1x').items[0]).not.toHaveProperty('backVideo');
    expect(newSection('slideshow', 'sec1x').items[0]).not.toHaveProperty('slideShade');
  });
  it('keeps the phone tab bar at five buttons at most, none of its own by default', () => {
    expect(MODULE_SPECS.tab_bar.items).toMatchObject({ min: 0, max: 5 });
    expect(SECTION_SPECS.branches.items?.max).toBe(12);
  });
});
