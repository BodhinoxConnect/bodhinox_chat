import { describe, expect, it } from 'vitest';
import { CARD_PARTS, DESIGN_GROUPS, readDesign, SHOP_DESIGN, withDesign, type DesignField, type ShopDesign } from './shop-design';
import { buttonFit } from './shop-design-css';
import { parseThemeSettings, readThemeSettings, resolveTheme, SHOP_TEMPLATES, ShopThemeError, themeCssVars } from './shop-templates';

/** A value each field takes, and one it must not. */
const good = (field: DesignField): unknown => (field.kind === 'color' ? '#12ab9f' : field.kind === 'px' ? field.max : field.kind === 'pick' ? field.options[0] : field.kind === 'on' ? true : ['price', 'name']);
const bad = (field: DesignField): unknown => (field.kind === 'color' ? 'red;}</style>' : field.kind === 'px' ? field.max + 1 : field.kind === 'pick' ? 'url(x)' : field.kind === 'on' ? 'yes' : ['price']);
const all = Object.fromEntries(DESIGN_GROUPS.map((group) => [group, Object.fromEntries(Object.entries(SHOP_DESIGN[group] as Record<string, DesignField>).map(([key, field]) => [key, good(field)]))]));

describe('the shop\'s own design', () => {
  it('stores nothing for a shop that set nothing, and draws it with the same variables as before', () => {
    for (const raw of [undefined, null, {}, { card: {} }, { card: { fill: null, gap: undefined, align: '' }, other: { fill: '#000000' } }]) {
      expect(readDesign(raw)).toBeUndefined();
      expect(parseThemeSettings({ design: raw })).not.toHaveProperty('design');
    }
    const theme = resolveTheme('fashion', {});
    expect(theme).not.toHaveProperty('design');
    expect(theme.layout).toEqual(SHOP_TEMPLATES.fashion.layout);
    expect(Object.keys(themeCssVars(theme)).filter((name) => /main-|second-|header-|-low$|^--text/.test(name))).toEqual([]);
  });

  it('takes every field of the table, and drops keys that are not in it', () => {
    expect(readDesign({ ...all, card: { ...all.card, css: 'x' }, script: { a: 1 } })).toEqual(all);
    expect(parseThemeSettings({ design: all }).design).toEqual(all);
  });

  it('refuses a wrong value when saving, by its place, and only loses that value when reading', () => {
    for (const group of DESIGN_GROUPS) for (const [key, field] of Object.entries(SHOP_DESIGN[group] as Record<string, DesignField>)) {
      const design = { ...all, [group]: { ...all[group], [key]: bad(field) } };
      expect(() => parseThemeSettings({ design }), `${group}.${key}`).toThrow(new ShopThemeError(`design.${group}.${key}`));
      const read = readThemeSettings({ headline: 'Hello', design });
      expect(read.headline).toBe('Hello');
      expect(read.design?.[group]).not.toHaveProperty(key);
      expect(read.design?.[group]).toEqual(Object.fromEntries(Object.entries(all[group]).filter(([k]) => k !== key)));
    }
  });

  it('refuses a block or a group of another shape instead of saving nothing', () => {
    for (const [design, place] of [['x', 'design'], [[], 'design'], [{ card: 'x' }, 'design.card'], [{ main: 3 }, 'design.main']] as const) {
      expect(() => parseThemeSettings({ design })).toThrow(new ShopThemeError(place));
      expect(readThemeSettings({ headline: 'Hello', design })).toMatchObject({ headline: 'Hello' });
    }
  });

  it('lets only numbers, checked colors and fixed words into the style sheet', () => {
    const vars = themeCssVars(resolveTheme('wellness', { design: all }));
    expect(Object.values(vars).join(' ')).not.toMatch(/[;{}<>]|url|undefined|NaN/);
  });

  it('keeps the name on every card, and each part once', () => {
    for (const parts of [[], ['price'], ['name', 'name'], ['name', 'stock'], [...CARD_PARTS, 'name'], 'name']) expect(readDesign({ card: { parts } })).toBeUndefined();
    expect(readDesign({ card: { parts: ['price', 'name'] } })).toEqual({ card: { parts: ['price', 'name'] } });
  });

  it('changes one field and goes back to nothing', () => {
    const one = withDesign(undefined, 'main', { fill: '#112233', corners: 0 });
    expect(one).toEqual({ main: { fill: '#112233', corners: 0 } });
    expect(withDesign(one, 'main', { fill: undefined })).toEqual({ main: { corners: 0 } });
    expect(withDesign(withDesign(one, 'main', { fill: undefined }), 'main', { corners: undefined })).toBeUndefined();
  });

  it('gives words on a color of the shop\'s own a color that can be read', () => {
    const vars = themeCssVars(resolveTheme('wellness', { design: { main: { fill: '#ffee00' }, header: { fill: '#101010' } } }));
    expect(vars['--shop-main-text']).toBe('#000000');
    expect(vars['--shop-header-text']).toBe('#ffffff');
  });

  it('draws a heading at its exact size on wide screens, whatever the heading size of the theme', () => {
    for (const headingSize of ['small', 'normal', 'large']) {
      const vars = themeCssVars(resolveTheme('wellness', { style: { headingSize }, design: { text: { bannerSize: 72 } } }));
      expect(Number(vars['--shop-banner']) * Number(vars['--shop-heading-scale']) * 48).toBeCloseTo(72, 0);
      expect(Number(vars['--shop-banner-low'])).toBeLessThan(Number(vars['--shop-banner']));
    }
  });

  it('takes a button color back where it could not be seen', () => {
    const design: ShopDesign = { main: { fill: '#202020' }, second: { text: '#ffffff' } };
    const dark = { ...SHOP_TEMPLATES.wellness.colors, background: '#1c1c1c', surface: '#262626', primary: '#ffffff' }, light = { ...dark, background: '#ffffff', surface: '#f4f4f4', primary: '#1c1c1c' };
    expect(buttonFit(design, dark)).toEqual({ '--shop-main-fill': 'initial', '--shop-main-text': 'initial', '--shop-main-line': 'initial' });
    expect(buttonFit(design, light)).toEqual({ '--shop-second-fill': 'initial', '--shop-second-text': 'initial', '--shop-second-line': 'initial' });
    expect(buttonFit(undefined, dark)).toEqual({});
    // So do the words of cards without a color behind them.
    expect(buttonFit({ card: { text: '#222222', priceColor: '#ffcc66' } }, dark)).toEqual({ '--shop-card-text': 'initial' });
  });
});
