import { describe, expect, it } from 'vitest';
import { CARD_PARTS, DESIGN_GROUPS, keptDesign, readDesign, SHOP_DESIGN, withDesign, type DesignField, type ShopDesign } from './shop-design';
import { buttonFit } from './shop-design-css';
import { contrastRatio, mixHex, paintedColors, parseThemeSettings, readableOn, readThemeSettings, resolveTheme, SHOP_TEMPLATES, ShopThemeError, themeCssVars, themeOn } from './shop-templates';

/** A value each field takes, and one it must not. */
const good = (field: DesignField): unknown => (field.kind === 'color' ? '#12ab9f' : field.kind === 'px' ? field.max : field.kind === 'pick' ? field.options[0] : field.kind === 'on' ? true : field.kind === 'image' ? 'media:11111111-1111-4111-8111-111111111111' : field.kind === 'link' ? '/collections/sale' : field.kind === 'words' ? 'My bag; }</style>' : ['price', 'name']);
const bad = (field: DesignField): unknown => (field.kind === 'color' ? 'red;}</style>' : field.kind === 'px' ? field.max + 1 : field.kind === 'pick' ? 'url(x)' : field.kind === 'on' ? 'yes' : field.kind === 'image' ? 'http://a.example/x.png' : field.kind === 'link' ? 'javascript:alert(1)' : field.kind === 'words' ? 'x'.repeat(field.max + 1) : ['price']);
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
    expect(Object.keys(themeCssVars(theme)).filter((name) => /main-|second-|header-|-low$|^--text|option-|chosen-|circle-|field-|window-|panel-|pill-|cart-|-icon$|-star$|font-sub|font-accent|footer-|menu-|row-|count-|shot-|open-size|tool-size|news-|summary-|find-|photo-|phone-links/.test(name))).toEqual([]);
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
      expect(read.design?.[group] ?? {}).not.toHaveProperty(key);
      expect(read.design?.[group] ?? {}).toEqual(Object.fromEntries(Object.entries(all[group]).filter(([k]) => k !== key)));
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

  it('gives the footer and the menu their own look', () => {
    const vars = themeCssVars(resolveTheme('wellness', { design: { footer: { fill: '#101010', pad: 100, size: 16 }, header: { menuSize: 18, menuCase: 'normal' } } }));
    expect(vars).toMatchObject({ '--shop-footer-fill': '#101010', '--shop-footer-text': '#ffffff', '--shop-footer-size': '16px', '--shop-menu-size': '18px', '--shop-menu-case': 'none' });
    expect(vars['--shop-footer-pad']).toContain('100px');
    expect(themeCssVars(resolveTheme('wellness', { design: { footer: { size: 16 } } }))).not.toHaveProperty('--shop-footer-text');
  });

  it('keeps the cart readable on a color of its own, and what is the shop\'s through another theme', () => {
    const vars = (design: ShopDesign) => themeCssVars(resolveTheme('wellness', { design }));
    const dark = vars({ summary: { fill: '#101010', border: 0 }, main: { fill: '#111111' } });
    expect(dark).toMatchObject({ '--shop-summary-surface': '#101010', '--shop-summary-text': '#ffffff', '--shop-summary-shadow': '0 0 #0000' });
    expect(dark).not.toHaveProperty('--shop-summary-main-fill');
    expect(contrastRatio(dark['--shop-summary-primary'], '#101010')).toBeGreaterThanOrEqual(4.5);
    expect(vars({ summary: { corners: 4 } })).not.toHaveProperty('--shop-summary-shadow');
    // A see-through field in it lies on its color.
    expect(vars({ summary: { fill: '#101010' }, fields: { fill: '#80808022' } })['--shop-card-field-text']).toBe('#ffffff');
    expect(vars({ cart: { lineGap: 8, priceFont: 'body' }, panel: { inner: '#112233' }, find: { corners: 0, letterCase: 'upper' } })).toMatchObject({
      '--shop-cart-gap': '8px', '--shop-cart-font': 'var(--shop-font-body)', '--shop-panel-inner': '#112233', '--shop-find-corners': '0px', '--shop-find-case': 'uppercase' });
    expect(keptDesign({ cart: { title: 'My bag', added: 'count', lineGap: 8 } })).toEqual({ cart: { title: 'My bag', added: 'count' } });
  });
  it('takes words as one clean line', () => {
    expect(readDesign({ cart: { title: '  My\n bag ' } })).toEqual({ cart: { title: 'My bag' } });
    expect(readDesign({ cart: { title: '   ' } })).toBeUndefined();
  });

  it('gives the lines of the footer a color when only their thickness is set, and keeps seconds out of the style sheet', () => {
    const vars = (design: ShopDesign) => themeCssVars(resolveTheme('wellness', { design }));
    expect(vars({ footer: { border: 3, smallSize: 12 } })).toMatchObject({ '--shop-footer-border': '3px', '--shop-footer-small': '12px' });
    expect(vars({ footer: { border: 3 } })['--shop-footer-line']).toContain('currentColor');
    expect(vars({ footer: { border: 0 } })).not.toHaveProperty('--shop-footer-line');
    expect(vars({ news: { seconds: 2, size: 12, letterCase: 'upper' } })).toMatchObject({ '--shop-news-size': '12px', '--shop-news-case': 'uppercase' });
    expect(vars({ news: { seconds: 2 } })).toEqual(vars({}));
    expect(keptDesign({ news: { seconds: 8, size: 12 } })).toEqual({ news: { seconds: 8 } });
  });

  it('gives the row of the menu and the number on the cart words that can be read', () => {
    const vars = (header: ShopDesign['header']) => themeCssVars(resolveTheme('wellness', { design: { header } }));
    expect(vars({ rowFill: '#101010', countFill: '#ffee00' })).toMatchObject({ '--shop-row-text': '#ffffff', '--shop-count-text': '#000000' });
    // Words alone stand on the color of the header, so a header that is see-through never takes it from them.
    // A color for the words alone paints nothing behind them.
    expect(vars({ fill: '#101010', rowText: '#eeeeee' })).not.toHaveProperty('--shop-row-fill');
    expect(vars({ rowText: '#eeeeee' })['--shop-row-text']).toBe('#eeeeee');
    expect(vars({ phoneRow: true })['--shop-phone-links']).toBe('calc(3.25rem + 1px)');
    expect(vars({ openSize: 18, toolSize: 12, shotShape: 'tall', shotCorners: 0 })).toMatchObject({ '--shop-open-size': '18px', '--shop-tool-size': '12px', '--shop-shot-shape': '3 / 4', '--shop-shot-corners': '0px' });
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

describe('colors of the palette and see-through ones', () => {
  const PALETTE = { primary: '#112233', background: '#ffffff', surface: '#f4f4f4' };

  it('are stored as they were chosen and drawn with the palette of now', () => {
    const design = { main: { fill: '@primary' }, header: { fill: '@PRIMARY80', text: '#FFFFFFCC' }, card: { fill: '@surface', parts: ['name'] } };
    const stored = parseThemeSettings({ colors: PALETTE, design });
    expect(stored.design).toEqual({ main: { fill: '@primary' }, header: { fill: '@primary80', text: '#ffffffcc' }, card: { fill: '@surface', parts: ['name'] } });
    expect(resolveTheme('wellness', stored).design).toEqual({ main: { fill: '#112233' }, header: { fill: '#11223380', text: '#ffffffcc' }, card: { fill: '#f4f4f4', parts: ['name'] } });
    const changed = resolveTheme('wellness', { ...stored, colors: { ...PALETTE, primary: '#445566' } });
    expect(themeCssVars(changed)).toMatchObject({ '--shop-main-fill': '#445566', '--shop-header-fill': '#44556680' });
    expect(JSON.stringify([changed, themeCssVars(changed)])).not.toContain('@');
  });

  it('are refused when saving and left out one by one when reading, when they are wrong', () => {
    const design = { main: { fill: '@brand', text: '@text' } };
    expect(() => parseThemeSettings({ design })).toThrow(new ShopThemeError('design.main.fill'));
    expect(readThemeSettings({ design }).design).toEqual({ main: { text: '@text' } });
  });

  it('are not for the palette itself', () => {
    for (const color of ['@accent', '#11223380']) expect(() => parseThemeSettings({ colors: { primary: color } })).toThrow(new ShopThemeError('colors.primary'));
  });

  it('count in contrast as they look on what is behind them', () => {
    expect(contrastRatio('#00000080', '#ffffff')).toBeCloseTo(contrastRatio('#7f7f7f', '#ffffff'), 5);
    expect(contrastRatio('#00000000', '#ffffff')).toBe(1);
    expect(mixHex('#ffffff', '#00000080', 1)).toBe('#7f7f7f');
    expect(readableOn('#ffffff80')).toBe('#000000');
    const inside = paintedColors({ ...SHOP_TEMPLATES.wellness.colors, ...PALETTE }, ['#00000022'], null);
    expect(inside).toMatchObject({ background: '#dddddd', text: '#000000' });
  });

  it('give words that can be read on the page, and other ones on a section of other colors', () => {
    const theme = resolveTheme('wellness', { colors: PALETTE, design: { main: { fill: '#ffffff33' }, header: { fill: '#00000022' }, card: { fill: '#ffffff22' }, badge: { saleFill: '#00000022' } } });
    expect(themeCssVars(theme)).toMatchObject({ '--shop-main-text': '#000000', '--shop-header-text': '#000000' });
    expect(theme.layout.look?.paint?.['--shop-text']).toBe('#000000');
    expect(theme.layout.look?.badge?.saleText).toBe('#000000');
    expect(themeOn(theme, '#1c1c1c').layout.look?.paint?.['--shop-text']).toBe('#ffffff');
    expect(buttonFit(theme.design, { ...theme.colors, background: '#1c1c1c', surface: '#262626' })).toMatchObject({ '--shop-main-text': '#ffffff' });
    expect(buttonFit({ main: { fill: '#ffffff33', text: '#000000' } }, { ...theme.colors, background: '#1c1c1c', surface: '#262626' })).toMatchObject({ '--shop-main-fill': 'initial' });
  });
  it('leave the theme alone where cards are not see-through', () => {
    const theme = resolveTheme('wellness', { design: { card: { fill: '#ffee00' } } });
    expect(themeOn(theme, '#1c1c1c')).toBe(theme);
  });
});

describe('the photos of the product page', () => {
  it('take the ready choices alone, and nothing while they are as usual', () => {
    expect(readDesign({ photos: { show: 'grid', fit: 'whole' } })).toEqual({ photos: { show: 'grid', fit: 'whole' } });
    for (const photos of [{}, { show: '', fit: null }]) expect(parseThemeSettings({ design: { photos } })).not.toHaveProperty('design');
    expect(() => parseThemeSettings({ design: { photos: { show: 'under' } } })).toThrow(new ShopThemeError('design.photos.show'));
    expect(readThemeSettings({ design: { photos: { show: 'zigzag', fit: 'whole' } } }).design).toEqual({ photos: { fit: 'whole' } });
  });
});

describe('what stands at the price', () => {
  it('keeps 0 pieces, which is never, and refuses half a piece', () => {
    expect(readDesign({ prices: { lowStock: 0, tax: true } })).toEqual({ prices: { lowStock: 0, tax: true } });
    expect(() => parseThemeSettings({ design: { prices: { lowStock: 2.5 } } })).toThrow(new ShopThemeError('design.prices.lowStock'));
  });
});

describe('options, fields, windows, panels and the rest', () => {
  const vars = (design: ShopDesign) => themeCssVars(resolveTheme('wellness', { design }));

  it('never put words of one color on an unknown other one', () => {
    expect(vars({ options: { fill: '#101010', chosenFill: '#ffee00' } })).toMatchObject({ '--shop-option-text': '#ffffff', '--shop-chosen-text': '#000000', '--shop-chosen-line': '#ffee00' });
    // Words alone bring the color that is usually behind them along, so they can be read on a section of other colors too.
    expect(vars({ options: { text: '#222222' } })['--shop-option-fill']).toBe(SHOP_TEMPLATES.wellness.colors.surface);
    expect(vars({ fields: { text: '#222222' } })['--shop-field-fill']).toBe('#ffffff');
    expect(vars({ fields: { corners: 0 } })).not.toHaveProperty('--shop-field-fill');
  });

  it('keep a color circle easy to press', () => {
    expect(vars({ circles: { size: 24 } })['--shop-circle-box']).toBe('44px');
    expect(vars({ circles: { size: 64 } })['--shop-circle-box']).toBe('72px');
    expect(vars({ circles: { corners: 4 } })).not.toHaveProperty('--shop-circle-box');
  });

  it('give what is in a dark window colors that can be read there, and buttons that can be seen', () => {
    const dark = vars({ window: { fill: '#101010', corners: 0, shadow: 'none' }, main: { fill: '#111111' } });
    expect(dark).toMatchObject({ '--shop-window-surface': '#101010', '--shop-window-text': '#ffffff', '--shop-window-corners': '0px', '--shop-window-shadow': '0 0 #0000' });
    expect(contrastRatio(dark['--shop-window-primary'], '#101010')).toBeGreaterThanOrEqual(4.5);
    expect(dark).not.toHaveProperty('--shop-window-main-fill');
    expect(dark['--shop-main-fill']).toBe('#111111');
    expect(vars({ window: { fill: '#101010' }, main: { fill: '#ffee00' } })['--shop-window-main-fill']).toBe('#ffee00');
    // Only an edge: the colors stay the shop's.
    expect(Object.keys(vars({ panel: { border: 2 } })).filter((key) => key.startsWith('--shop-panel-'))).toEqual(['--shop-panel-border']);
    // Nobody knows what is behind a window, so it is never see-through.
    expect(vars({ window: { fill: '#00000080' } })['--shop-window-surface']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('have words that can be read in a window, a panel, the header and on a card, where a see-through color lies on those', () => {
    const see = '#80808022';
    const set = vars({ window: { fill: '#101010' }, panel: { fill: '#101010' }, header: { fill: '#101010' }, options: { fill: see, chosenFill: see }, fields: { fill: see }, pill: { fill: see } });
    expect(set).toMatchObject({ '--shop-option-text': '#000000', '--shop-chosen-text': '#000000', '--shop-field-text': '#000000', '--shop-pill-text': '#000000' });
    for (const name of ['window-option', 'window-chosen', 'window-pill', 'panel-field', 'header-field']) expect(set[`--shop-${name}-text`], name).toBe('#ffffff');
    expect(set).toMatchObject({ '--shop-card-field-text': '#000000', '--shop-card-pill-text': '#000000' });
    // Nothing more for a solid color, or for words the shop chose itself.
    const same = vars({ window: { fill: '#101010' }, options: { fill: '#ffee00', chosenFill: see, chosenText: '#123456' } });
    for (const name of ['option', 'chosen']) expect(same).not.toHaveProperty(`--shop-window-${name}-text`);
  });

  it('set the font and capitals of one level of headings', () => {
    expect(vars({ text: { titleFont: 'body', smallCase: 'upper' } })).toMatchObject({ '--shop-title-font': 'var(--shop-font-body)', '--shop-small-case': 'uppercase' });
  });

  it('take the links and pictures the rest of the shop takes', () => {
    const read = (emptyLink: string) => readDesign({ cart: { emptyLink } })?.cart?.emptyLink;
    expect([read('/'), read('/ALL'), read('https://a.example/x')]).toEqual(['/', '/all', 'https://a.example/x']);
    for (const link of ['//evil.example', '/admin', 'javascript:alert(1)', 'http://a.example']) expect(read(link), link).toBeUndefined();
    expect(readDesign({ tab: { picture: 'data:image/png;base64,AA' } })).toBeUndefined();
  });

  it('tell product cards about the letters of the currency', () => {
    expect(resolveTheme('wellness', { design: { prices: { code: true } } }).layout.look).toEqual({ code: true });
  });

  it('draw stars in their color, and in the usual one where it could not be seen', () => {
    const design: ShopDesign = { stars: { color: '#ffc800', count: 'hide' } }, page = SHOP_TEMPLATES.wellness.colors;
    expect(vars(design)['--shop-star']).toBe('#ffc800');
    expect(buttonFit(design, { ...page, background: '#ffd000', surface: '#ffe060' })).toEqual({ '--shop-star': 'initial' });
    expect(buttonFit(design, { ...page, background: '#1c1c1c', surface: '#262626' })).toEqual({});
  });

  it('tell product cards and the suggested products what the layout alone does not say', () => {
    expect(resolveTheme('wellness', { design: { stars: { count: 'hide' }, together: { count: '2', title: 'more' } } }).layout.look).toEqual({ noCount: true, together: { count: '2', title: 'more' } });
    expect(resolveTheme('wellness', { design: { stars: { color: '#ffc800' } } }).layout).not.toHaveProperty('look');
    // No more products than are loaded, and no heading but one of ours.
    for (const together of [{ count: '5' }, { count: 4 }, { title: 'Buy now!' }]) expect(() => parseThemeSettings({ design: { together } })).toThrow(ShopThemeError);
  });

  it('keep what is not a look when the shop takes another theme', () => {
    expect(keptDesign({ card: { swipe: true }, options: { look: 'list' }, cart: { coupon: 'closed' }, buyBar: { phone: 'hide', wide: true }, together: { count: '2' }, stars: { color: '#ffc800', count: 'hide' } }))
      .toEqual({ card: { swipe: true }, cart: { coupon: 'closed' }, buyBar: { phone: 'hide', wide: true }, together: { count: '2' }, stars: { count: 'hide' } });
    expect(keptDesign(undefined)).toBeUndefined();
    expect(keptDesign({ main: { corners: 4 } })).toBeUndefined();
    expect(keptDesign({ main: { corners: 4 }, card: { view: true, gap: 4 }, header: { height: 60, lightLogo: 'https://a.example/l.png' }, cart: { nameCaps: true, emptyLink: '/all' }, prices: { code: true } }))
      .toEqual({ card: { view: true }, header: { lightLogo: 'https://a.example/l.png' }, cart: { emptyLink: '/all' }, prices: { code: true } });
  });
});

describe('the photos of the product page', () => {
  it('give the style sheet their sizes, and a line of some color once there is an edge', () => {
    const vars = (photos: ShopDesign['photos']) => Object.fromEntries(Object.entries(themeCssVars(resolveTheme('wellness', { design: { photos } }))).filter(([name]) => name.startsWith('--shop-photo-')));
    expect(vars({ small: 56, between: 0, corners: 12, show: 'right', own: true })).toEqual({ '--shop-photo-small': '56px', '--shop-photo-between': '0px', '--shop-photo-corners': '12px' });
    expect(vars({ border: 2 })['--shop-photo-line']).toContain('currentColor');
    expect(vars({ borderColor: '#112233' })).toEqual({});
  });
  it('stay those of the chosen color through another theme', () => {
    expect(keptDesign({ photos: { own: true, corners: 4 } })).toEqual({ photos: { own: true } });
  });
});

describe('cards, prices and lists', () => {
  const look = (design: ShopDesign) => resolveTheme('wellness', { design }).layout.look;
  it('are told what the card alone does not know', () => {
    expect(look({ prices: { oldFirst: true }, stars: { look: 'single' }, fields: { chips: true } })).toEqual({ oldFirst: true, stars: 'single', chips: true });
    expect(look({ prices: { few: true }, viewAll: { label: 'See more' } })).toBeUndefined();
  });
  it('have words that can be read on a see-through button', () => {
    expect(look({ card: { buttonFill: '#00000010' } })?.card?.buttonText).toBe('#000000');
    expect(look({ card: { buttonFill: '#000000' } })?.card).toEqual({ buttonFill: '#000000', buttonText: '#ffffff' });
  });
  it('keep the words of their button readable in a section of another color, and on a photo', () => {
    const { primary } = resolveTheme('wellness', {}).colors;
    const on = (card: ShopDesign['card'], layout: 'plain' | 'overlay' = 'plain', behind = '#101010') => {
      const theme = resolveTheme('wellness', { layout: { card: layout }, design: { card } });
      return [theme.layout.look?.card, themeOn(theme, behind).layout.look?.card] as const;
    };
    // Words alone are drawn on the color they were chosen on, everywhere.
    for (const card of on({ buttonText: '#ffffff' })) expect(card).toEqual({ buttonFill: primary, buttonText: '#ffffff' });
    for (const card of [{ buttonFill: '#00000010' }, { buttonFill: '#00000010', buttonText: '#000000' }]) expect(on(card).map((c) => c?.buttonText)).toEqual(['#000000', '#ffffff']);
    for (const card of on({ buttonFill: '#00000010' }, 'overlay')) expect(card?.buttonFill).toMatch(/^#[0-9a-f]{6}$/);
  });
  it('keep their words and what buyers can do through another theme', () => {
    expect(keptDesign({ card: { swipe: true, swipeWide: true, buttonPhone: 'hide', across: 4 }, viewAll: { label: 'See more', look: 'main' }, fields: { chips: true, corners: 2 } }))
      .toEqual({ card: { swipe: true, swipeWide: true, buttonPhone: 'hide' }, viewAll: { label: 'See more' }, fields: { chips: true } });
  });
});

describe('the bar above the header', () => {
  it('has words that can be read on a color of its own, and only a color where one was chosen', () => {
    const vars = (news: ShopDesign['news']) => themeCssVars(resolveTheme('wellness', { design: { news } }));
    expect(vars({ fill: '#101010' })).toMatchObject({ '--shop-news-fill': '#101010', '--shop-news-text': '#ffffff' });
    expect(vars({ text: '#eeeeee' })).not.toHaveProperty('--shop-news-fill');
    expect(vars({ size: 14 })).not.toHaveProperty('--shop-news-text');
  });
});
