import { describe, expect, it } from 'vitest';
import { drawOwnCss, OWN_CSS_LISTS, OWN_CSS_MAX, ownCssClass, ownCssColors, parseOwnCss } from './shop-css';
import { readSectionCode, sectionCode } from './shop-section-code';
import {
  BLOCK_KINDS, contentOf, emptyContent, OWN_CSS_BLOCKS, OWN_CSS_SECTIONS, parseSection, parseShopDocument, readShopContent, readShopDocument, SHOP_SECTION_TYPES, takesOwnCss, videoFile, withoutRefused, type BlockKind,
} from './shop-sections';
import { EMPTY_THEME, ShopThemeError } from './shop-templates';

const draw = (css: string) => drawOwnCss('abc1', css).split(`.${ownCssClass('abc1', css)}`).join('$');
const codes = (css: string) => parseOwnCss(css).problems.map(({ line, code }) => `${line} ${code}`);

describe('own CSS that can be used', () => {
  it('is put together from its parts, under the section\'s own class', () => {
    expect(draw('Section { BACKGROUND: linear-gradient(to right, #FFF 0%, rgba(0,0,0,.5) 100%); padding: 10px 2rem }'))
      .toBe('$${background:linear-gradient(to right,#fff 0%,rgb(0 0 0 / 0.5) 100%);padding:10px min(2rem,6cqw)}');
    expect(draw('h2, a:hover { color: var(--shop-primary) }')).toBe(`$$ h2{color:var(--shop-primary)}\n$$ a:not([class*=shop-button-radius],[class*=inset-0]):hover{color:var(--shop-primary)}`);
    expect(draw('p, li-x { color: red }')).toBe('');
    expect(draw('p { color: red }')).toBe(`$$ :is(p,[data-rich] li,[data-field] li){color:red}`);
    expect(draw('picture { transition: all .3s ease; }')).toBe(`$$ img:not([aria-hidden]>*,[class*=-z-10]){transition:0.3s all ease}`);
  });
  it('follows the width of the shop\'s own frame', () => {
    expect(draw('@media (max-width: 767px) { h1 { font-size: 2rem } }')).toBe(`@container (max-width:47.99rem){$$ h1{font-size:max(12px,min(2rem,12cqw))}}`);
    expect(draw('@media (min-width:768px){h1{font-size:4rem}}')).toContain('@container (min-width:48rem){');
  });
  it('may have comments in any language', () => expect(codes('/* 제목 "x" */ h1 { color: red } /* it\'s */')).toEqual([]));
  it('reaches no link that lies over a whole banner or slide', () => {
    // The link of shop-sections.tsx is found by this word of its classes.
    for (const css of ['a{background-color:#fff}', 'link:hover{background-color:#fff}']) expect(draw(css)).toContain(':not([class*=shop-button-radius],[class*=inset-0])');
    expect(draw('picture{opacity:.5}')).not.toMatch(/ a[:{]/);
  });
  it('has another class when the words are others', () => expect(ownCssClass('abc1', 'a{color:red}')).not.toBe(ownCssClass('abc1', 'a{color:blue}')));
});

describe('own CSS that is refused', () => {
  it.each([
    'a{color:red}</style><script>alert(1)</script>', '/* </style> */a{color:red}', '<!-- a{color:red} -->', 'a{background:u\\72l(x)}', '/* \\ */a{color:red}',
    'a{background:url(https://x.example/a.png)}', 'a{background:URL(x)}', 'a{background:ur/**/l(x)}', 'a{back/**/ground:red}', 'a{background:image-set(x)}', '@import url(x);', '@IMPORT x;', '@font-face{color:red}',
    '@keyframes a{color:red}', '@media print{a{color:red}}', '@media (max-width:767px),print{a{color:red}}', '@media (max-width:767px){@media (min-width:768px){a{color:red}}}', '@container (min-width:48rem){a{color:red}}',
    'a{content:"x"}', 'a::before{color:red}', 'a{position:fixed}', 'a{POSITION:Sticky}', 'a{z-index:9}', 'a{display:none}', 'a{pointer-events:none}', 'a{visibility:hidden}', 'a{filter:none}', 'a{-moz-binding:none}',
    'a{opacity:0}', 'a{opacity:.29}', 'a{opacity:29%}', 'a{color:transparent}', 'a{color:#0000}', 'a{color:rgba(0,0,0,.1)}',
    'a{color:var(--x)}', 'a{color:var(--shop-primary,red)}', 'a{--shop-bg:red}', 'a{color:expression(alert(1))}', 'a{padding:calc(1px)}', 'a{color:env(x)}', 'a{color:red!important}',
    'a{color:rеd}', 'a{color:ｒｅｄ}', 'a{color:red\u0000}', 'a{color:red‮}', 'K{color:red}', 'a b{color:red}',
    '*{color:red}', 'body{color:red}', ':root{color:red}', '.x{color:red}', '#x{color:red}', 'a[href]{color:red}', 'section button{color:red}', 'a>b{color:red}', 'a:focus{color:red}', 'a:hover:hover{color:red}', 'a,{color:red}', '{color:red}',
    'a{b{color:red}}', 'a{color:red', '/* a{color:red}', 'a{color}', 'a{:red}', 'a{color:}',
    'a{transform:scale(99)}', 'a{transform:translate(50px) translatex(50px)}', 'a{transform:rotate(90deg)}', 'a{padding:-1px}', 'a{padding:201px}', 'a{padding:1e3px}', 'a{margin-top:-1px}', 'a{margin-left:1px}', 'a{box-shadow:0 0 0 9999px red}',
    'a{font-size:1px}', 'a{font-family:arial}', 'a{transition:all 99s}', 'a{background:linear-gradient(red)}', 'a{background:linear-gradient(url(x),red)}', 'a{background:red,blue}', 'a{color:#12345}',
  ])('%s', (css) => {
    expect(codes(css).length).toBeGreaterThan(0);
    expect(draw(css)).toBe('');
  });
  it('for its length, also when it is endless', () => {
    expect(codes(`/*${'x'.repeat(OWN_CSS_MAX)}*/`)).toEqual(['1 long']);
    for (const part of ['{', '(', 'a{', 'a{color:(', '@media (max-width:767px){', '}']) expect(draw(part.repeat(100_000))).toBe('');
  });
  it('says the line and why, and draws the rest', () => {
    const css = 'a {\n  color: red;\n  z-index: 3;\n}\n@import x;\nb { color: red }\np { font-size: 999px }';
    expect(codes(css)).toEqual(['3 property', '5 at', '6 selector', '7 value']);
    expect(draw(css)).toBe(`$$ a:not([class*=shop-button-radius],[class*=inset-0]){color:red}`);
  });
});

describe('own CSS stays inside its section and readable', () => {
  it.each([
    'section{transform:scale(1.05)}', 'section{box-shadow:inset 0 0 4px red}', 'section,button{box-shadow:inset 0 0 4px red}', 'section{opacity:.5}', 'section{text-shadow:0 0 2px red}', 'section{font-size:20px}', 'section{text-decoration:underline}',
    'picture{transform:translate(3em,-3em)}', 'picture{transform:translate(5%)}', 'button{transform:translatey(-11px)}', 'button{transform:scale(1.11)}', 'text{transform:translatey(-2px)}', 'link{transform:scale(1.05)}', 'heading{transform:rotate(2deg)}',
    'link{opacity:.9}', 'button{opacity:.5}', 'text{color:#000000fe}', 'text{color:rgb(0 0 0 / 99%)}', 'text{color:currentcolor}', 'button{background:currentcolor}', 'text{font-size:11px}', 'text{font-size:1em}', 'heading{font-size:200%}',
    'text{line-height:10px}', 'text{line-height:.5}', 'text{line-height:1em}', 'link{text-decoration:line-through}', 'link{text-decoration:underline 10px white}', 'link{text-underline-offset:1em}',
    'button{box-shadow:0 -20px 0 10px #fff}', 'button{padding:41px}', 'picture{padding:41px}', 'section{background-image:none}',
    // Found by attacking it: words that were pushed out of sight, or a link that lay over the price.
    'link { padding: 200px; background: #fff }', 'link{border:20px solid #fff}', 'link{box-shadow:0 0 4px #fff}', 'link{font-size:40px}', 'link{background-color:#fff8}', 'section { padding-left: 200px }', 'section{padding:81px}', 'p { padding-left: 200px }', 'text{margin-top:1px}', 'heading{padding:1px}',
    'p { font-size: 120px }', 'heading{font-size:121px}', 'section { letter-spacing: 20px }', 'section{letter-spacing:5.1px}', 'section{word-spacing:10.1px}', 'text{letter-spacing:1px}', 'section:hover { color: var(--shop-bg) }', 'p:hover { color: #ffffff }', 'h1:hover{color:red}',
    'section { border-radius: 50%; padding: 0 }', 'section{border-radius:41px}', 'section{border-radius:1rem}', 'section{border-radius:var(--shop-radius)}',
  ])('%s', (css) => expect(codes(css).length).toBeGreaterThan(0));
  it('has a short list for each name', () => {
    expect(OWN_CSS_LISTS.get('link')).toEqual(['color', 'font-weight', 'font-style', 'background-color', 'text-decoration', 'text-underline-offset']);
    expect(OWN_CSS_LISTS.get('p')).toEqual(['color', 'font-weight', 'font-style', 'text-transform', 'text-align', 'line-height', 'font-size']);
    for (const [name, list] of OWN_CSS_LISTS) if (!['section', 'button', 'picture', 'img'].includes(name)) expect(list.some((one) => /^(padding|margin|border|box|background$)/.test(one))).toBe(false);
  });
  it('gets smaller on a phone', () => {
    expect(draw('heading{font-size:120px}')).toContain('{font-size:max(12px,min(120px,12cqw))}');
    expect(draw('section{padding:10px 80px 200px;padding-left:0}')).toBe('$${padding:10px min(80px,6cqw) 200px;padding-left:0}');
    expect(draw('section{padding:40px}')).toBe('$${padding:40px min(40px,6cqw)}');
  });
  it('draws the one background that counts', () =>
    expect(draw('section { background-image: linear-gradient(#000,#000); background-color: #fff }')).toBe('$${background:#fff}'));
  it('lets a button grow with its letters', () => {
    expect(draw('button{font-size:40px}')).toContain('{font-size:40px;height:auto;min-height:2.75rem;line-height:1.2}');
    expect(draw('button{color:red}')).not.toContain('height');
  });
  it('does not reach pictures behind words', () => expect(draw('img{opacity:.3}')).toBe('$$ img:not([aria-hidden]>*,[class*=-z-10]){opacity:0.3}'));
  it('tells its colors to the check before publishing', () => {
    const css = 'heading{color:#ABC}h2{color:hsl(120,100%,25%)}button{background:rgb(255,0,0,.5);color:var(--shop-text)}section{background:linear-gradient(to top left,red 10%,rgb(0 0 255 / .5),var(--shop-text) 0)}a:hover{color:red}@media(max-width:767px){button{color:white}}';
    expect(ownCssColors(css, { '--shop-text': '#111111' }, 'wide')).toEqual({
      h1: { color: '#aabbcc' }, h2: { color: '#008000' }, h3: { color: '#aabbcc' }, button: { backs: ['#ff000080'], color: '#111111' }, section: { backs: ['#ff0000', '#0000ff80', '#111111'] }, 'link:hover': { color: '#ff0000' },
    });
    expect(ownCssColors(css, {}, 'phone').button?.color).toBe('#ffffff');
  });
});

describe('where own CSS is used', () => {
  const kinds = (items: object[]) => takesOwnCss('home', { type: 'blocks', items: items as never });
  it('is in sections without prices, products, search or sign-up', () => {
    expect(SHOP_SECTION_TYPES.filter((type) => !OWN_CSS_SECTIONS.has(type)).sort()).toEqual(['best_sellers', 'featured_collection', 'featured_product', 'form', 'lookbook', 'product_grid', 'quick_order', 'recently_viewed', 'signup']);
    for (const type of SHOP_SECTION_TYPES) expect(takesOwnCss('home', { type, items: [] })).toBe(OWN_CSS_SECTIONS.has(type));
  });
  it('is in blank sections without such a block, at any level and also hidden', () => {
    expect(BLOCK_KINDS.filter((kind) => !OWN_CSS_BLOCKS.has(kind)).sort()).toEqual(['form', 'popup', 'product', 'products', 'search']);
    for (const kind of BLOCK_KINDS) {
      const takes = OWN_CSS_BLOCKS.has(kind as BlockKind);
      expect(kinds([{ kind: 'heading' }, { kind }])).toBe(takes);
      expect(kinds([{ kind, hide: 'yes' }])).toBe(takes);
      expect(kinds([{ kind: 'group', groupId: 'grp1' }, { kind: 'group', groupId: 'grp2', inGroup: 'grp1' }, { kind, inGroup: 'grp2' }])).toBe(takes);
    }
    expect(kinds([{ kind: 'something_new' }])).toBe(false);
  });
  it('is never on the cart or the account', () => expect(['cart', 'account', 'product', 'home'].map((page) => takesOwnCss(page, { type: 'text', items: [] }))).toEqual([false, false, true, true]));
});

describe('own CSS of a section', () => {
  const section = (css: unknown) => ({ id: 'txt001', type: 'text', settings: { text: 'Hi' }, items: [], style: { top: 24, css } });
  const fieldOf = (css: unknown) => { try { parseSection(section(css), 's'); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };
  it('is kept as it was typed, and not at all when it is empty', () => {
    expect(parseSection(section(' a {\r\n\tcolor: RED;\r\n} '), 's').style).toEqual({ top: 24, css: 'a {\n  color: RED;\n}' });
    for (const css of ['', '  ', null, undefined]) expect(parseSection(section(css), 's').style).toEqual({ top: 24 });
  });
  it('is refused with the field', () => { for (const css of ['a{z-index:1}', 7, {}, ['a{color:red}']]) expect(fieldOf(css)).toBe('s.style.css'); });
  it('goes by itself when it was stored and is refused today', () => {
    const stored = { ...emptyContent(), sections: [section('a{z-index:1}')] };
    expect(readShopContent(stored).sections[0].style).toEqual({ top: 24 });
    expect(readShopDocument({ template: 'wellness', theme: EMPTY_THEME, ...stored }, { template: 'wellness', theme: {}, document: {} }).sections[0].style).toEqual({ top: 24 });
  });
  it('does not keep an old draft from being published', () => {
    const draft = (style: object) => ({ template: 'wellness', theme: EMPTY_THEME, ...emptyContent(), sections: [{ ...section(null), style }, { id: 'ban001', type: 'banner', settings: { heading: 'Hi', backVideo: 'https://www.youtube.com./watch?v=x' }, items: [] }] });
    const old = draft({ top: 24, css: 'section{opacity:.5}' });
    expect(() => parseShopDocument(old)).toThrow(ShopThemeError);
    const [text, banner] = contentOf(parseShopDocument(withoutRefused(old))).sections;
    expect(text.style).toEqual({ top: 24 });
    expect(banner.settings.heading).toBe('Hi');
    expect(banner.settings.backVideo ?? null).toBe(null);
    // What is wrong in any other way is still refused.
    expect(() => parseShopDocument(withoutRefused(draft({ top: 'x' })))).toThrow(ShopThemeError);
  });
  it('has no video file from YouTube or a name of a home network', () => {
    for (const url of ['https://www.youtube.com./watch?v=x', 'https://youtu.be./x', 'https://x.home.arpa/a', 'https://x.home.arpa./a', 'https://home.arpa/a']) expect(videoFile(url)).toBe(null);
    expect(videoFile('https://cdn.example.com/a.mp4')).toBe('https://cdn.example.com/a.mp4');
  });
  it('stays behind when a section goes to another shop', () =>
    expect(readSectionCode(sectionCode('One', parseSection(section('a{color:red}'), 's')))?.section.style).toEqual({ top: 24 }));
  it('is refused by the shop with what a database cannot keep, also in a comment', () => {
    for (const sign of ['\u0000', '\ud83d', '\udc00', '\u202e', '\u2066', '\u0007']) expect(fieldOf(`/* a${sign}b */a{color:red}`)).toBe('s.style.css');
    expect(fieldOf('/* \u{1f600} */a{color:red}')).toBe(null);
  });
});
