import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

vi.mock('next/navigation', () => ({ usePathname: () => '/s/demo', useRouter: () => ({ push() {}, replace() {} }) }));
vi.mock('next-intl/server', () => ({ getTranslations: vi.fn() }));
vi.mock('./shop-fonts', () => ({ SHOP_FONT_CLASSES: '' }));

import { parseShopContent, type ShopModuleId } from '@/lib/commerce/shop-sections';
import { parseThemeSettings, resolveTheme } from '@/lib/commerce/shop-templates';
import { ShopFrameView } from './shop-frame';
import { closeOthers, panelRoom } from './shop-header';

type Raw = { content?: object; theme?: object; template?: string; openModule?: ShopModuleId };
const draw = ({ content = {}, theme = {}, template = 'wellness', openModule }: Raw = {}) => {
  const doc = parseShopContent(content);
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ShopPublic: en.ShopPublic }}>
      <ShopFrameView t={(key) => key} preview={!!openModule} openModule={openModule} shop={{ handle: 'demo', name: 'Demo', theme: resolveTheme(template, parseThemeSettings(theme)), logoUrl: null, whatsappPhone: null, menu: doc.menu, footer: doc.footer, pages: { about: false, contact: false, faq: false }, modules: doc.modules }}>x</ShopFrameView>
    </NextIntlClientProvider>);
};
const part = (html: string, tag: 'header' | 'footer') => html.match(new RegExp(`<${tag}[\\s\\S]*</${tag}>`))![0];
const menu = [{ label: 'Shop', link: '/all', badge: 'New', wide: true, picture: { image: 'https://a.example/x.png', title: 'Gifts <b>', link: '/collections/gifts' }, under: [{ label: 'Oils', link: '/all', badge: 'Sale' }] }];

describe('the menu of the shop', () => {
  it('opens a wide panel from a summary, inside the header, with the picture once in it and once in the folded menu', () => {
    const header = part(draw({ content: { menu } }), 'header');
    expect(header).toMatch(/<details><summary[^>]*>[\s\S]*?<\/summary><div class="absolute inset-x-0 top-full z-30">/);
    expect(header.split('src="https://a.example/x.png"')).toHaveLength(3);
    expect(header.split('href="/s/demo/collections/gifts"')).toHaveLength(3);
    expect(header).toContain('Gifts &lt;b&gt;');
    expect(header).toContain('Shop <span');
  });
  it('is the small list it always was without a panel, and then hides the picture', () => {
    const header = part(draw({ content: { menu: [{ ...menu[0], wide: false }] } }), 'header');
    expect(header).toContain('<details class="relative"><summary');
    expect(header).not.toContain('a.example');
  });
  it('stands on the side the shop picked on phones, once on every look', () => {
    for (const template of ['wellness', 'fashion', 'food', 'grocery']) for (const phoneMenu of [undefined, 'left', 'right']) {
      const header = part(draw({ template, theme: { design: { header: { phoneMenu } } } }), 'header');
      expect(header.split('lucide-menu ')).toHaveLength(2);
      // On phones the links beside the logo are not shown, and so is the landmark around them when its button is elsewhere.
      if (phoneMenu === 'left') for (const [, names] of header.matchAll(/<nav([^>]*)>(?:(?!<\/nav>)[\s\S])*?<\/nav>/g)) expect(/@3xl:hidden|"text-sm"| hidden |"hidden /.test(names), names).toBe(true);
      if (phoneMenu) expect(header.indexOf('lucide-menu ') < header.indexOf('aria-label="home"'), `${template} ${phoneMenu}`).toBe(phoneMenu === 'left');
    }
  });
});

describe('the finer settings of the header', () => {
  const own = (header: object, style: object = {}, content: object = { menu }) => part(draw({ content, theme: { style, design: { header } } }), 'header');
  it('folds, opens the first of, or opens all links under a link on phones', () => {
    expect(own({})).not.toMatch(/<details[^>]* open=/);
    const two = { menu: [{ label: 'Home', link: '/' }, ...menu, { ...menu[0], label: 'More' }] };
    expect(own({ phoneLinks: 'first' }, {}, two).split(/<details[^>]* open=""/)).toHaveLength(2);
    const all = own({ phoneLinks: 'open' }, {}, two);
    expect(all).not.toContain('group/fold');
    expect(all.split('>Oils ')).toHaveLength(5);
  });
  it('has a row of links on phones, once, under a name of its own', () => {
    expect(own({})).not.toContain('menuRow');
    expect(own({ phoneRow: true }).split('<nav aria-label="menuRow"')).toHaveLength(2);
    expect(own({ phoneRow: true, rowFill: '#112233' })).toMatch(/@3xl:hidden [^"]*menuRow/);
  });
  it('leaves the logo out on the home page and still says the name', () => {
    const html = own({ logoHome: 'hide' });
    expect(html).toContain('<span class="sr-only">Demo</span>');
    expect(html).not.toContain('aria-label="home"');
  });
  it('puts the search icon on the side that was picked, once, and takes search away when it is hidden', () => {
    for (const template of ['wellness', 'fashion', 'grocery']) for (const searchSide of ['left', 'right']) {
      const html = part(draw({ template, theme: { style: { search: 'icon' }, design: { header: { searchSide } } } }), 'header');
      expect(html.split('href="/s/demo/search"'), `${template} ${searchSide}`).toHaveLength(2);
      expect(html.indexOf('href="/s/demo/search"') < html.indexOf('aria-label="home"'), `${template} ${searchSide}`).toBe(searchSide === 'left');
    }
    for (const template of ['wellness', 'fashion', 'grocery']) expect(draw({ template, theme: { style: { search: 'none' } } })).not.toContain('/s/demo/search');
  });
  it('is one that goes and comes back only when asked for', () => {
    expect(own({})).not.toContain('comesBack');
    expect(own({}, { headerStick: 'up' })).toMatch(/sticky top-0[^"]*comesBack/);
  });
});

describe('what opens from the menu', () => {
  it('closes the entry that was open, also one a click kept open, and leaves the focus at it', () => {
    const focus = vi.fn();
    const entry = (open: boolean, focused = false) => ({ open, contains: () => focused, querySelector: () => ({ focus }) });
    const [women, men, shoes] = [entry(true, true), entry(false), entry(true)], parentElement = { querySelectorAll: () => [women, men, shoes].filter((e) => e.open) };
    vi.stubGlobal('document', { activeElement: null });
    closeOthers(Object.assign(men, { open: true, parentElement }) as unknown as HTMLDetailsElement);
    vi.unstubAllGlobals();
    expect([women.open, men.open, shoes.open]).toEqual([false, true, false]);
    expect(focus).toHaveBeenCalledTimes(1);
  });
  it('is as tall as the window has room under the header, also where the builder draws it smaller, and never nothing', () => {
    expect([panelRoom(230, 800, 1), panelRoom(115, 400, 0.5), panelRoom(700, 720, 1)]).toEqual([570, 570, 120]);
  });
});

describe('the rest of the header', () => {
  it('can say account, search and cart in words, which are then their names too', () => {
    const usual = part(draw({ theme: { style: { search: 'icon' } } }), 'header'), words = part(draw({ theme: { style: { search: 'icon' }, design: { header: { tools: 'words' } } } }), 'header');
    expect(usual).not.toContain('@5xl:inline');
    for (const name of ['search.title', 'account.link', 'cart']) expect(words).toContain(`<span class="hidden @5xl:inline">${name}</span>`);
    expect(words).toContain('aria-label="search.title"');
  });
  it('has arrows at the offer bar only when asked for', () => {
    const bar = (settings: object) => draw({ content: { modules: { promo_bar: { on: true, settings, items: [{ text: 'A' }, { text: 'B' }] } } } });
    expect(bar({})).not.toContain('Previous message');
    expect(bar({ arrows: 'yes' })).toContain('aria-label="Previous message"');
    expect(bar({ arrows: 'yes' })).toContain('aria-label="Pause"');
  });
});

describe('the side cart', () => {
  const draws = (cart?: object) => draw({ openModule: 'side_cart', theme: { design: { cart } } }).match(/<div data-module="side_cart"[\s\S]*?<\/h2>/)![0];
  it('has the name the shop gave it, as plain text, and its number of items unless that is off', () => {
    expect(draws()).toMatch(/>Cart <span[^>]*>2 items<\/span><\/h2>/);
    expect(draws({ title: 'My <bag>', itemCount: 'hide' })).toMatch(/>My &lt;bag&gt;<\/h2>/);
  });
});

describe('the footer', () => {
  const footer = { pay: 'UPI, Visa', columns: [{ title: 'Help', links: [{ label: 'Track', link: '/all' }] }], order: ['policies', 'about'] };
  it('draws the own columns, the order and the ways to pay last, in every look', () => {
    for (const template of ['wellness', 'fashion', 'food']) {
      const html = part(draw({ template, content: { footer } }), 'footer');
      const places = ['pages.terms', 'footerNote', 'Help', 'UPI, Visa'].map((words) => html.indexOf(words));
      expect(places.every((at, i) => at > (places[i - 1] ?? 0)), template).toBe(true);
    }
  });
  it('folds its columns on phones alone, and sizes the policies and ways to pay apart', () => {
    for (const template of ['wellness', 'fashion', 'food']) {
      const draws = (design?: object) => part(draw({ template, content: { footer: { ...footer, columns: [...footer.columns, { links: [{ label: 'Bare', link: '/all' }] }] } }, theme: { design: { footer: design } } }), 'footer');
      expect(draws()).not.toMatch(/<details|footSmall/);
      const html = draws({ fold: true, smallSize: 12 });
      // A column without a title has nothing to fold under.
      expect(html.split('<details')).toHaveLength(2);
      expect(html.split('>Bare<')).toHaveLength(2);
      expect(html).toMatch(/<details class="[^"]*@2xl:hidden">[\s\S]*<div class="hidden @2xl:block">/);
      expect(html).toMatch(/footSmall[^>]*><a[^>]*>pages\.terms/);
      expect(html).toMatch(/footSmall[^>]*><span[^>]*>UPI/);
      expect(html).not.toMatch(/footSmall[^>]*><a[^>]*>Bare/);
    }
  });
  it('leaves nothing outside the parts a page without header and footer takes away', () => {
    const before = (raw: Raw) => draw(raw).replace(/<header[\s\S]*<\/header>/, '').replace(/<footer[\s\S]*<\/footer>/, '').replace(/ style="[^"]*"/, '').split(/<style[\s\S]*?<\/style>|<link[^>]*>/).join('').replace(/ shop[-_a-zA-Z0-9]*|_[-_a-zA-Z0-9]*/g, '');
    expect(before({ content: { menu, footer }, theme: { design: { header: { tools: 'words', cartCount: 'dot', phoneMenu: 'right', phoneRow: true, rowFill: '#112233', logoHome: 'hide' } } } })).toBe(before({}));
  });
});
