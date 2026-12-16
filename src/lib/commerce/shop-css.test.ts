import { describe, expect, it } from 'vitest';
import { drawOwnCss, OWN_CSS_MAX, ownCssClass, parseOwnCss } from './shop-css';
import { readSectionCode, sectionCode } from './shop-section-code';
import { emptyContent, parseSection, readShopContent, readShopDocument } from './shop-sections';
import { EMPTY_THEME, ShopThemeError } from './shop-templates';

const draw = (css: string) => drawOwnCss('abc1', css).split(`.${ownCssClass('abc1', css)}`).join('$');
const codes = (css: string) => parseOwnCss(css).problems.map(({ line, code }) => `${line} ${code}`);

describe('own CSS that can be used', () => {
  it('is put together from its parts, under the section\'s own class', () => {
    expect(draw('Section { BACKGROUND: linear-gradient(to right, #FFF 0%, rgba(0,0,0,.5) 100%); padding: 10px 2rem }'))
      .toBe('$${background:linear-gradient(to right,#fff 0%,rgb(0 0 0 / 0.5) 100%);padding:10px 2rem}');
    expect(draw('h2, p:hover { color: var(--shop-primary) }')).toBe('$$ h2,$$ :is(p,li):hover{color:var(--shop-primary)}');
    expect(draw('link { transition: all .3s ease; }')).toBe('$$ a:not([class*=shop-button-radius]){transition:0.3s all ease}');
  });
  it('follows the width of the shop\'s own frame', () => {
    expect(draw('@media (max-width: 767px) { h1 { font-size: 2rem } }')).toBe('@container (max-width:47.99rem){$$ h1{font-size:2rem}}');
    expect(draw('@media (min-width:768px){h1{font-size:4rem}}')).toContain('@container (min-width:48rem){');
  });
  it('may have comments in any language', () => expect(codes('/* 제목 "x" */ h1 { color: red } /* it\'s */')).toEqual([]));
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
    const css = 'a {\n  color: red;\n  z-index: 3;\n}\n@import x;\nb { color: red }\np { padding: 999px }';
    expect(codes(css)).toEqual(['3 property', '5 at', '6 selector', '7 value']);
    expect(draw(css)).toBe('$$ a:not([class*=shop-button-radius]){color:red}');
  });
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
  it('goes with a section to another shop', () =>
    expect(readSectionCode(sectionCode('One', parseSection(section('a{color:red}'), 's')))?.section.style?.css).toBe('a{color:red}'));
});
