import { describe, expect, it } from 'vitest';
import { footerOrder, opensMenu, shownFooter, withFooter, withMenuExtras } from './shop-menu';
import { contentMediaIds, parseShopContent, readShopContent, shownLinks } from './shop-sections';
import { EMPTY_THEME, ShopThemeError } from './shop-templates';

const MEDIA = 'media:11111111-1111-4111-8111-111111111111';
const fieldOf = (run: () => unknown) => { try { run(); } catch (error) { return error instanceof ShopThemeError ? error.field : String(error); } return null; };
const link = (rest = {}) => ({ label: 'Shop', link: '/all', ...rest });
const menuOf = (rest = {}) => parseShopContent({ menu: [link(rest)] }).menu[0];
const footerOf = (footer: unknown) => parseShopContent({ footer }).footer;

describe('a menu entry with more than words and a link', () => {
  it('stores nothing for an entry without it, so a menu saved before stays as it was', () => {
    for (const rest of [{}, { badge: '', wide: false, picture: null }, { wide: 'yes' }, { picture: { image: '', title: ' ' } }]) expect(menuOf(rest)).toEqual(link());
    expect(footerOf({ links: [link({ badge: 'New', wide: true })] }).links).toEqual([link()]);
  });
  it('keeps a badge on both levels, and a panel and its picture on the first', () => {
    const picture = { image: MEDIA, title: 'Gifts', text: 'For Diwali', link: '/collections/gifts' };
    const entry = { badge: 'New', wide: true, picture };
    expect(menuOf({ ...entry, under: [link(entry)] })).toEqual(link({ ...entry, under: [link({ badge: 'New' })] }));
  });
  it('refuses what is too long or leads elsewhere, by its place', () => {
    expect(fieldOf(() => menuOf({ badge: 'x'.repeat(15) }))).toBe('menu.0.badge');
    expect(fieldOf(() => menuOf({ under: [link({ badge: 7 })] }))).toBe('menu.0.under.0.badge');
    expect(fieldOf(() => menuOf({ picture: 'x' }))).toBe('menu.0.picture');
    expect(fieldOf(() => menuOf({ picture: { link: 'javascript:alert(1)' } }))).toBe('menu.0.picture.link');
    expect(fieldOf(() => menuOf({ picture: { image: 'http://a.example/x.png' } }))).toBe('menu.0.picture.image');
    expect(fieldOf(() => menuOf({ picture: { title: 'x'.repeat(61) } }))).toBe('menu.0.picture.title');
  });
  it('opens something when it has links, or a panel with something to see', () => {
    expect([menuOf(), menuOf({ picture: { title: 'Hi' } }), menuOf({ wide: true }), menuOf({ wide: true, picture: { link: '/all' } })].map(opensMenu)).toEqual([false, false, false, false]);
    expect([menuOf({ under: [link()] }), menuOf({ wide: true, picture: { title: 'Hi' } })].map(opensMenu)).toEqual([true, true]);
  });
  it('gives out its picture only while a panel shows it, and no way to a page that is closed', () => {
    const content = (wide: boolean) => parseShopContent({ menu: [link({ wide, picture: { image: MEDIA } })] });
    expect(contentMediaIds(EMPTY_THEME, content(true))).toEqual([MEDIA.slice(6)]);
    expect(contentMediaIds(EMPTY_THEME, content(false))).toEqual([]);
    // An entry that leads to a closed page is not in the menu.
    const closed = parseShopContent({ customPages: [{ id: 'page01', slug: 'sale', title: 'Sale', hidden: true, sections: [] }], menu: [link({ link: '/pages/sale', wide: true, picture: { image: MEDIA } })] });
    expect(contentMediaIds(EMPTY_THEME, closed)).toEqual([]);
    const entry = menuOf({ wide: true, picture: { title: 'Hi', link: '/pages/sale#top' } });
    expect(shownLinks([entry], [{ slug: 'sale', hidden: true }])[0].picture?.link).toBeNull();
    expect(shownLinks([entry], [{ slug: 'sale', hidden: false }])[0]).toBe(entry);
  });
  it('is changed as it is typed, and loses what is emptied', () => {
    const typed = withMenuExtras(withMenuExtras(link(), { badge: 'New ', wide: true }), { picture: { title: 'Hi ' } });
    expect(typed).toEqual(link({ badge: 'New ', wide: true, picture: { image: null, title: 'Hi ', text: null, link: null } }));
    expect(withMenuExtras(typed, { badge: '', wide: false, picture: { title: null } })).toEqual(link());
  });
});

describe('what the footer can have besides its links', () => {
  it('stores nothing when nothing is set', () => {
    for (const footer of [{}, { columns: [], pay: '', order: [] }, { columns: [{ title: '', links: [] }] }]) expect(Object.keys(footerOf(footer)).sort()).toEqual(['contact', 'links', 'text']);
  });
  it('keeps columns, the ways to pay and the order', () => {
    const footer = { columns: [{ title: 'Help', links: [link()] }, { title: null, links: [link()] }], pay: 'UPI, Visa', order: ['contact', 'about'] };
    expect(footerOf(footer)).toMatchObject(footer);
  });
  it('refuses too much or something unknown, by its place, and reads the rest of the shop without it', () => {
    expect(fieldOf(() => footerOf({ columns: Array(5).fill({ title: 'x', links: [] }) }))).toBe('footer.columns');
    expect(fieldOf(() => footerOf({ columns: ['x'] }))).toBe('footer.columns.0');
    expect(fieldOf(() => footerOf({ columns: [{ title: 'x', links: Array(9).fill(link()) }] }))).toBe('footer.columns.0.links');
    expect(fieldOf(() => footerOf({ columns: [{ title: 'x', links: [link({ link: 'data:x' })] }] }))).toBe('footer.columns.0.links.0.link');
    expect(fieldOf(() => footerOf({ pay: 'x'.repeat(121) }))).toBe('footer.pay');
    for (const order of ['about', ['about', 'about'], ['script']]) expect(fieldOf(() => footerOf({ order }))).toBe('footer.order');
    expect(readShopContent({ sections: [], menu: [link()], footer: { pay: 7 } }).menu).toEqual([link()]);
  });
  it('draws every part once, those the order does not name after the others', () => {
    expect(footerOrder(undefined, false)).toEqual(['about', 'social', 'links', 'columns', 'policies', 'contact']);
    expect(footerOrder(['contact', 'about'], false)).toEqual(['contact', 'about', 'social', 'links', 'columns', 'policies']);
    expect(new Set(footerOrder(['social'], true)).size).toBe(6);
  });
  it('is changed as it is typed, and loses what is emptied', () => {
    const usual = footerOf({}), changed = withFooter(usual, { pay: 'UPI ', order: ['contact'], columns: [{ title: 'A', links: [] }] });
    expect(changed).toMatchObject({ pay: 'UPI ', order: ['contact'], columns: [{ title: 'A' }] });
    expect(withFooter(changed, { pay: '', order: null, columns: [] })).toEqual(usual);
  });
  it('leaves out links to a closed page, and a column that has none left', () => {
    const closed = link({ link: '/pages/sale' });
    const footer = footerOf({ links: [closed, link()], columns: [{ title: 'Gone', links: [closed] }, { title: 'Help', links: [closed, link()] }] });
    expect(shownFooter(footer, [{ slug: 'sale', hidden: true }])).toMatchObject({ links: [link()], columns: [{ title: 'Help', links: [link()] }] });
    expect(shownFooter(footerOf({}), undefined)).toEqual(footerOf({}));
  });
});

describe('the settings of the offer bar and the welcome popup', () => {
  const settingsOf = (id: string, settings: unknown) => (parseShopContent({ modules: { [id]: { on: true, settings, items: [] } } }).modules as Record<string, { settings: object }>)[id].settings;
  it('are stored only where they differ from how it always was', () => {
    expect(settingsOf('promo_bar', { arrows: 'no' })).toEqual({});
    expect(settingsOf('promo_bar', { arrows: 'yes' })).toEqual({ arrows: 'yes' });
    expect(Object.keys(settingsOf('welcome_popup', { when: 'time', pages: 'all', often: 'once', picturePlace: 'top', scrollPart: 40 })).sort()).toEqual(['buttonLabel', 'buttonLink', 'code', 'delay', 'heading', 'image', 'text']);
    expect(settingsOf('welcome_popup', { when: 'scroll', scrollPart: 60, often: 'week' })).toMatchObject({ when: 'scroll', scrollPart: 60, often: 'week' });
    expect(fieldOf(() => settingsOf('welcome_popup', { scrollPart: 95 }))).toBe('modules.welcome_popup.settings.scrollPart');
  });
  it('take five texts in the bar, and not six', () => {
    const bar = (n: number) => parseShopContent({ modules: { promo_bar: { on: true, items: Array(n).fill({ text: 'Hi' }) } } }).modules!.promo_bar!.items.length;
    expect(bar(5)).toBe(5);
    expect(fieldOf(() => bar(6))).toBe('modules.promo_bar.items');
  });
});
