// Backlog 297: what a theme may hold of an own font and button shadows, how it is drawn, and that the switch off draws it as before.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LINK_BUTTON_CLASSES, linkEdge, videoTheme } from '@/components/shop-public/link-page-look';
import { OwnFontFace } from '@/components/shop-public/own-font-face';
import { withUploaded } from '@/components/commerce/store-site/builder-own-font';
import { LINK_BUTTON_LOOKS } from './link-page-limits';
import { pageDesignEnabled, withoutPageDesign } from './page-design-config';
import { readDesign } from './shop-design';
import { contrastRatio, paintedColors, parseThemeSettings, readThemeSettings, resolveTheme, SHOP_FONTS, SHOP_TEMPLATES, ShopThemeError, themeCssVars } from './shop-templates';
import { contentMediaIds, emptyContent } from './shop-sections';

const ID = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f', FILE = `media:${ID}`;
const ownFont = { file: FILE, name: 'Brand', use: ['heading', 'accent'] };
const refused = (own: unknown) => { try { parseThemeSettings({ ownFont: own }); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };

describe('the own font of a theme', () => {
  it('is only a file of the library by its id, a plain name, and known places', () => {
    expect(parseThemeSettings({ ownFont }).ownFont).toEqual(ownFont);
    expect(parseThemeSettings({ ownFont: { ...ownFont, use: ['x', 'body', 'body', 7], css: '}' } }).ownFont).toEqual({ file: FILE, name: 'Brand', use: ['body'] });
    for (const file of ['https://a.example/f.woff2', ID, `${FILE}")`, 'media:x', null, 7]) expect(refused({ ...ownFont, file }), String(file)).toBe('ownFont.file');
    expect(refused({ ...ownFont, use: 'heading' })).toBe('ownFont.use');
    expect(refused({ ...ownFont, name: 'x'.repeat(61) })).toBe('ownFont.name');
    for (const none of [null, undefined]) expect(parseThemeSettings({ ownFont: none })).not.toHaveProperty('ownFont');
  });

  it('is lost alone when what is stored is refused', () => {
    const theme = readThemeSettings({ colors: { primary: '#123456' }, ownFont: { file: 'x' } });
    expect(theme.colors).toEqual({ primary: '#123456' });
    expect(theme).not.toHaveProperty('ownFont');
  });

  it('comes before the chosen font where it is used, and its name is in no style', () => {
    const vars = themeCssVars(resolveTheme('wellness', { font: { body: 'inter' }, ownFont: { ...ownFont, name: '"}</style><script>' } }));
    expect(vars['--shop-font-heading']).toBe(`ShopOwnFont, ${SHOP_FONTS.lora}`);
    expect(vars['--shop-font-body']).toBe(SHOP_FONTS.inter);
    expect(vars['--shop-font-accent']).toBe(`ShopOwnFont, ${SHOP_FONTS.inter}`);
    expect(vars).not.toHaveProperty('--shop-font-sub');
    expect(JSON.stringify(vars)).not.toContain('script');
    expect(resolveTheme('wellness', { ownFont: { ...ownFont, use: [] } })).not.toHaveProperty('ownFont');
  });

  it('is never one of the pictures a theme makes public', () => expect(contentMediaIds(parseThemeSettings({ ownFont }), emptyContent())).toEqual([]));

  it('keeps its places when the file is replaced', () => {
    expect(withUploaded(undefined, ID, 'Brand Sans.WOFF2')).toEqual({ file: FILE, name: 'Brand Sans', use: ['heading', 'body'] });
    expect(withUploaded({ ...ownFont, use: ['body'] } as never, ID, 'a.woff2').use).toEqual(['body']);
    expect(refused(withUploaded(undefined, ID, `${'x'.repeat(90)}.woff2`))).toBeNull();
  });
});

describe('OwnFontFace', () => {
  const draw = (url: string | null) => renderToStaticMarkup(<OwnFontFace url={url} />);
  it('loads only our own addresses, with swap', () => {
    expect(draw(`/api/public/store/veda/media/${ID}`)).toBe(`<style>@font-face{font-family:ShopOwnFont;src:url("/api/public/store/veda/media/${ID}") format("woff2");font-display:swap}</style>`);
    for (const bad of [null, '', 'https://a.example/f.woff2', '//a.example/f', '/api/x") }', '/api/</style>', "/api/a'b", '/api/a\\22']) expect(draw(bad), String(bad)).toBe('');
  });
});

describe('button shadows', () => {
  it('are fixed options of both buttons', () => {
    const vars = themeCssVars(resolveTheme('wellness', { design: { main: { shadow: 'hard' }, second: { shadow: 'soft' } } }));
    expect(vars['--shop-main-shadow']).toBe('4px 4px 0 var(--shop-text)');
    expect(vars['--shop-second-shadow']).toContain('rgb(0 0 0');
    expect(readDesign({ main: { shadow: '0 0 9px red' } })).toBeUndefined();
  });
});

describe('the switch', () => {
  it('is exactly "true"', () => expect([undefined, '', '1', 'TRUE', 'true'].map((PAGE_DESIGN_ENABLED) => pageDesignEnabled({ PAGE_DESIGN_ENABLED }))).toEqual([false, false, false, false, true]));
  it('off draws the theme as if neither had been saved', () => {
    const before = { colors: { primary: '#123456' }, design: { main: { corners: 4 } } };
    const after = { ...before, ownFont, design: { main: { corners: 4, shadow: 'hard' }, second: { shadow: 'soft' } } };
    expect(resolveTheme('food', withoutPageDesign(readThemeSettings(after)))).toEqual(resolveTheme('food', before));
    expect(resolveTheme('food', withoutPageDesign(readThemeSettings({})))).toEqual(resolveTheme('food', {}));
  });
});

describe('the link page over a video', () => {
  it('has words and a main color that can be read on a dark and on a white picture, in every template', () => {
    for (const { id, colors } of Object.values(SHOP_TEMPLATES)) {
      const on = paintedColors(colors, ['#1c1c1c', '#595959'], '#ffffff');
      for (const back of ['#1c1c1c', '#595959']) { expect(contrastRatio(on.text, back), id).toBeGreaterThanOrEqual(4.5); expect(contrastRatio(on.primary, back), id).toBeGreaterThanOrEqual(4.5); }
      expect(contrastRatio(on.text, on.surface), id).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('gives the Shadow look an edge that can be seen on the page and around the button, in every template and over the video', () => {
    expect(LINK_BUTTON_CLASSES.shadow).toContain('border-[var(--link-edge)]');
    const base = resolveTheme('wellness', {});
    const dark = { ...SHOP_TEMPLATES.wellness.colors, background: '#1c1c1c', surface: '#2a2a2a', text: '#f5f5f5' };
    for (const colors of [dark, ...Object.values(SHOP_TEMPLATES).map((t) => t.colors)]) {
      const over = paintedColors(colors, ['#1c1c1c', '#595959'], '#ffffff');
      for (const [video, on, backs] of [[false, colors, [colors.background, colors.surface]], [true, over, ['#1c1c1c', '#595959', over.surface]]] as const) {
        const edge = linkEdge({ ...base, colors }, video);
        for (const back of backs) expect(contrastRatio(edge, back), `${on.background} ${back}`).toBeGreaterThanOrEqual(3);
      }
    }
  });
  it('keeps that edge at 3:1 on the page for any colors of the owner', () => {
    const base = resolveTheme('wellness', {}), some = ['#ffffff', '#cccccc', '#949494', '#777777', '#666666', '#333333', '#000000', '#ffcc00', '#0044ff'];
    for (const background of some) for (const text of some) for (const surface of some) {
      const theme = { ...base, colors: { ...base.colors, background, text, surface } };
      expect(contrastRatio(linkEdge(theme, false), background), `${text} on ${background}`).toBeGreaterThanOrEqual(3);
      for (const back of ['#1c1c1c', '#595959']) expect(contrastRatio(linkEdge(theme, true), back)).toBeGreaterThanOrEqual(3);
    }
    const grey = linkEdge({ ...base, colors: { ...base.colors, background: '#ffffff', surface: '#ffffff', text: '#666666' } }, false);
    expect(grey).toBe('#666666');
  });
  it('chooses the words on a see-through product card again over the video', () => {
    const words = (theme: ReturnType<typeof resolveTheme>) => theme.layout.look?.paint?.['--shop-text'];
    const glass = resolveTheme('wellness', { design: { card: { fill: '#ffffff33' } } }), white = resolveTheme('wellness', { design: { card: { fill: '#ffffff' } } });
    expect([words(glass), words(videoTheme(glass))]).toEqual(['#000000', '#ffffff']);
    expect(words(videoTheme(white))).toBe('#000000');
  });
  it('has a class for every look, each easy to press', () => { for (const look of LINK_BUTTON_LOOKS) expect(LINK_BUTTON_CLASSES[look]).toContain('min-h-12'); });
});
