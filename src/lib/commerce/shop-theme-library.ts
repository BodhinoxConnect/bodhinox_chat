/**
 * The theme library of the online store: twelve ready-made looks on top of the six shop templates
 * (shop-templates.ts). A theme is data only: colors, a font pair, layout, finishing touches and a
 * starter home page. Using one writes those choices into the shop's draft, so a theme is never stored
 * by name and nothing new has to be saved. Client-safe; every value passes the same validation as a
 * hand-made look (parseShopDocument).
 *
 * Starter texts come from `t` (Commerce.storeThemes) and are true for any shop: no numbers, reviews,
 * discounts or delivery promises. Starter pictures are empty; the shop adds its own.
 */
import { keptDesign } from './shop-design';
import { newSection, type FieldValues, type SectionStyle, type ShopDocument, type ShopSection, type ShopSectionType } from './shop-sections';
import { resolveTheme, SHOP_COLOR_KEYS, SHOP_LAYOUT_OPTIONS, type ResolvedShopTheme, type ShopTemplateId, type ShopThemeSettings } from './shop-templates';

export const SHOP_THEME_INDUSTRIES = ['fashion', 'beauty', 'food', 'home', 'jewellery', 'electronics'] as const;
export type ShopThemeIndustry = (typeof SHOP_THEME_INDUSTRIES)[number];

/** Translations of the namespace Commerce.storeThemes. */
export type ShopThemeT = (key: string) => string;

export interface ShopThemePreset {
  /** Also the key of the theme's name and description: themes.<id>.name, themes.<id>.description. */
  id: string;
  template: ShopTemplateId;
  industry: ShopThemeIndustry;
  theme: Pick<ShopThemeSettings, 'colors' | 'font' | 'layout' | 'style'>;
  /** The theme's own home page. */
  starter: (t: ShopThemeT) => ShopSection[];
}

/** A section as the starters write it: type, settings, blocks, style. Everything left out is the section's default. */
type Part = [type: ShopSectionType, settings?: FieldValues, items?: FieldValues[], style?: SectionStyle];

const build = (id: string, parts: Part[]): ShopSection[] => parts.map(([type, settings, items, style], i) => {
  const base = newSection(type, `${id}${i + 1}`);
  return {
    ...base, settings: { ...base.settings, ...settings },
    items: items ? items.map((item) => ({ ...base.items[0], ...item })) : base.items,
    ...(style && { style }),
  };
});

// Blocks several themes share.
const all = (t: ShopThemeT) => ({ buttonLabel: t('starter.shopNow'), buttonLink: '/all' });
const steps = (t: ShopThemeT): FieldValues[] => [1, 2, 3].map((n) => ({ heading: t(`starter.step${n}`), text: t(`starter.step${n}Text`) }));
const questions = (t: ShopThemeT): FieldValues[] => [1, 2, 3].map((n) => ({ question: t(`starter.q${n}`), answer: t(`starter.a${n}`) }));
const ticker = (t: ShopThemeT): FieldValues[] => ['welcome', 'lookAround', 'askUs'].map((key) => ({ text: t(`starter.${key}`) }));
const chat = (t: ShopThemeT) => ({ heading: t('starter.chatHeading'), text: t('starter.chatText'), buttonLabel: t('starter.chatButton') });
const hero = (t: ShopThemeT, id: string) => ({ heading: t(`themes.${id}.heading`), text: t(`themes.${id}.text`), ...all(t) });
const story = (t: ShopThemeT, id: string) => ({ heading: t(`themes.${id}.storyHeading`), text: t(`themes.${id}.storyText`) });
const collage = (t: ShopThemeT): FieldValues[] => [
  { heading: t('starter.allProducts'), link: '/all' }, { heading: t('starter.favourites'), link: '/all' }, { heading: t('starter.lookAround'), link: '/all' },
];

export const SHOP_THEMES: readonly ShopThemePreset[] = [
  {
    // Handloom warmth: terracotta on cream, a classic serif and tall photos with room around them.
    id: 'loom', template: 'fashion', industry: 'fashion',
    theme: {
      colors: { primary: '#7a3b2e', accent: '#d9a441', background: '#fbf6ee', surface: '#ffffff', text: '#2b1d17' },
      font: { heading: 'playfair', body: 'dm_sans' },
      layout: { hero: 'full', columns: 4, image: 'portrait', categories: 'tiles', radius: 4, header: 'centered', card: 'plain', product: 'sticky', footer: 'centered' },
      style: { buttons: 'square', spacing: 'roomy', search: 'icon', motion: 'fade' },
    },
    starter: (t) => build('loom', [
      ['banner', { ...hero(t, 'loom'), style: 'full', height: 'large', align: 'left', overlay: 35 }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 8 }],
      ['image_text', { ...story(t, 'loom'), imageSide: 'left' }, undefined, { scheme: 'card', width: 'full' }],
      ['collage', { title: t('starter.lookAround'), imageSide: 'right' }, collage(t)],
      ['steps', { title: t('starter.stepsTitle') }, steps(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'primary', width: 'full' }],
    ]),
  },
  {
    // Black, white and stone: large capitals, a first picture that fills the screen, no corners at all.
    id: 'line', template: 'fashion', industry: 'fashion',
    theme: {
      colors: { primary: '#111111', accent: '#d8d1c4', background: '#ffffff', surface: '#f4f2ef', text: '#111111' },
      font: { heading: 'manrope', body: 'inter' },
      layout: { hero: 'full', columns: 3, image: 'portrait', categories: 'chips', radius: 0, header: 'inline', card: 'plain', product: 'stacked', footer: 'columns' },
      style: { width: 'wide', buttons: 'square', headingSize: 'large', headingCase: 'upper', spacing: 'tight', search: 'icon' },
    },
    starter: (t) => build('line', [
      ['banner', { ...hero(t, 'line'), style: 'full', height: 'screen', align: 'left', overlay: 20 }, undefined, { width: 'full', space: 'none' }],
      ['product_grid', { title: t('starter.favourites'), limit: 6, columns: '3' }],
      ['collage', { imageSide: 'left' }, collage(t), { width: 'full' }],
      ['product_grid', { title: t('starter.more'), limit: 8, sort: 'name', view: 'slider' }],
      ['text', { ...story(t, 'line'), align: 'left' }, undefined, { scheme: 'accent', width: 'full' }],
      ['faq', { title: t('starter.faqTitle') }, questions(t)],
    ]),
  },
  {
    // Sport: a strong color band, lime moving text, technical capitals and product cards packed close.
    id: 'stride', template: 'electronics', industry: 'fashion',
    theme: {
      colors: { primary: '#c2360f', accent: '#d6f23b', background: '#ffffff', surface: '#f1f2ee', text: '#14171a' },
      font: { heading: 'space_grotesk', body: 'inter' },
      layout: { hero: 'split', columns: 4, image: 'square', categories: 'chips', radius: 8, header: 'band', card: 'bordered', product: 'sticky', footer: 'dark' },
      style: { width: 'wide', buttons: 'pill', headingSize: 'large', headingCase: 'upper', spacing: 'tight', search: 'icon' },
    },
    starter: (t) => build('stride', [
      ['marquee', { speed: 'fast' }, ticker(t), { scheme: 'accent', width: 'full', space: 'none' }],
      ['banner', { ...hero(t, 'stride'), style: 'split', height: 'large' }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 8 }],
      ['columns', { title: t('starter.stepsTitle'), align: 'left' }, steps(t), { scheme: 'dark', width: 'full' }],
      ['product_grid', { title: t('starter.more'), limit: 8, sort: 'name', view: 'slider' }],
      ['whatsapp', chat(t), undefined, { scheme: 'primary' }],
    ]),
  },
  {
    // Soft and romantic: rose on blush, an airy serif, very round corners and pill buttons.
    id: 'petal', template: 'beauty', industry: 'beauty',
    theme: {
      colors: { primary: '#9d3c62', accent: '#f1cabd', background: '#fdf5f3', surface: '#ffffff', text: '#3a2230' },
      font: { heading: 'cormorant', body: 'dm_sans' },
      layout: { hero: 'split', columns: 4, image: 'portrait', categories: 'chips', radius: 28, header: 'centered', card: 'plain', product: 'stacked', footer: 'centered' },
      style: { buttons: 'pill', headingSize: 'large', spacing: 'roomy', search: 'icon', motion: 'fade' },
    },
    starter: (t) => build('petal', [
      ['banner', { ...hero(t, 'petal'), style: 'split', height: 'large', align: 'left' }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 4 }],
      ['image_text', { ...story(t, 'petal'), ...all(t), imageSide: 'right' }, undefined, { scheme: 'accent' }],
      ['product_grid', { title: t('starter.more'), limit: 8, sort: 'name', view: 'slider' }],
      ['steps', { title: t('starter.stepsTitle') }, steps(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'card' }],
    ]),
  },
  {
    // Skincare bench: cool white, deep blue and pale aqua, one calm sans and cards with thin borders.
    id: 'pure', template: 'beauty', industry: 'beauty',
    theme: {
      colors: { primary: '#1f3b4d', accent: '#cbe2e5', background: '#f5f8f9', surface: '#ffffff', text: '#13242e' },
      font: { heading: 'manrope', body: 'manrope' },
      layout: { hero: 'split', columns: 4, image: 'square', categories: 'chips', radius: 14, header: 'inline', card: 'bordered', product: 'split', footer: 'columns' },
      style: { headingSize: 'small', spacing: 'roomy', search: 'icon' },
    },
    starter: (t) => build('pure', [
      ['banner', { ...hero(t, 'pure'), style: 'split', height: 'medium', align: 'left' }],
      ['product_grid', { title: t('starter.favourites'), limit: 4 }],
      ['columns', { title: t('starter.stepsTitle'), align: 'left' }, steps(t), { scheme: 'accent', width: 'full' }],
      ['image_text', { ...story(t, 'pure'), imageSide: 'left' }],
      ['categories', { title: t('starter.categories') }],
      ['faq', { title: t('starter.faqTitle') }, questions(t), { scheme: 'card', width: 'full' }],
    ]),
  },
  {
    // Herbal calm: deep green and honey on oat, a bookish serif and large category tiles.
    id: 'grove', template: 'wellness', industry: 'beauty',
    theme: {
      colors: { primary: '#2f5d3a', accent: '#d3a24c', background: '#f6f2e7', surface: '#fffdf8', text: '#1f2a22' },
      font: { heading: 'lora', body: 'nunito' },
      layout: { hero: 'split', columns: 3, image: 'square', categories: 'tiles', radius: 20, header: 'inline', card: 'plain', product: 'split', footer: 'dark' },
      style: { buttons: 'pill', search: 'bar', motion: 'fade' },
    },
    starter: (t) => build('grove', [
      ['banner', { ...hero(t, 'grove'), style: 'split', height: 'large', align: 'left' }, undefined, { scheme: 'primary', width: 'full', space: 'none' }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 6 }],
      ['image_text', { ...story(t, 'grove'), imageSide: 'right' }, undefined, { scheme: 'card' }],
      ['steps', { title: t('starter.stepsTitle') }, steps(t)],
      ['faq', { title: t('starter.faqTitle') }, questions(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'primary' }],
    ]),
  },
  {
    // Bakery counter: toasted orange and butter yellow, round friendly letters and food photos first.
    id: 'crumb', template: 'food', industry: 'food',
    theme: {
      colors: { primary: '#a4471c', accent: '#f2b33d', background: '#fff8ef', surface: '#ffffff', text: '#3b2414' },
      font: { heading: 'poppins', body: 'nunito' },
      layout: { hero: 'full', columns: 3, image: 'square', categories: 'tiles', radius: 20, header: 'band', card: 'bordered', product: 'stacked', footer: 'dark' },
      style: { buttons: 'pill', search: 'bar' },
    },
    starter: (t) => build('crumb', [
      ['banner', { ...hero(t, 'crumb'), style: 'full', height: 'medium', align: 'left', overlay: 35 }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 6 }],
      ['image_text', { ...story(t, 'crumb'), imageSide: 'left' }, undefined, { scheme: 'accent' }],
      ['product_grid', { title: t('starter.more'), limit: 8, sort: 'name', view: 'slider' }],
      ['steps', { title: t('starter.stepsTitle') }, steps(t), { scheme: 'card' }],
      ['whatsapp', chat(t)],
    ]),
  },
  {
    // Weekly shop: search first, tidy rows with a plus button, small steps between sections.
    id: 'basket', template: 'grocery', industry: 'food',
    theme: {
      colors: { primary: '#1d7a3e', accent: '#f6c445', background: '#f4f8f2', surface: '#ffffff', text: '#16261b' },
      font: { heading: 'nunito', body: 'inter' },
      layout: { hero: 'band', columns: 4, image: 'square', categories: 'tiles', radius: 14, header: 'minimal', card: 'row', product: 'compact', footer: 'columns' },
      style: { headingSize: 'small', spacing: 'tight', search: 'bar' },
    },
    starter: (t) => build('basket', [
      ['banner', { ...hero(t, 'basket'), style: 'band', height: 'small', align: 'left' }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 9 }],
      ['steps', { title: t('starter.stepsTitle') }, steps(t), { scheme: 'card' }],
      ['product_grid', { title: t('starter.more'), limit: 12, sort: 'name' }],
      ['faq', { title: t('starter.faqTitle') }, questions(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'accent' }],
    ]),
  },
  {
    // Studio pottery: sand and dark umber, a thin tall serif, three quiet columns and a lot of air.
    id: 'clay', template: 'fashion', industry: 'home',
    theme: {
      colors: { primary: '#59402f', accent: '#d5c3a6', background: '#f2ece2', surface: '#faf7f1', text: '#2e2621' },
      font: { heading: 'cormorant', body: 'manrope' },
      layout: { hero: 'full', columns: 3, image: 'portrait', categories: 'chips', radius: 0, header: 'centered', card: 'plain', product: 'sticky', footer: 'centered' },
      style: { width: 'normal', buttons: 'square', headingSize: 'large', spacing: 'roomy', search: 'icon', motion: 'fade' },
    },
    starter: (t) => build('clay', [
      ['banner', { ...hero(t, 'clay'), style: 'full', height: 'screen', align: 'left', overlay: 20 }, undefined, { width: 'full', space: 'none' }],
      ['text', { ...story(t, 'clay'), align: 'center' }],
      ['product_grid', { title: t('starter.favourites'), limit: 6 }],
      ['image_text', { heading: t('starter.aboutHeading'), text: t('starter.aboutText'), imageSide: 'right' }, undefined, { scheme: 'dark', width: 'full' }],
      ['collage', { imageSide: 'left' }, collage(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'accent' }],
    ]),
  },
  {
    // Modern home: forest green and peach, names on the pictures, wide tiles and soft corners.
    id: 'nook', template: 'wellness', industry: 'home',
    theme: {
      colors: { primary: '#2b4a42', accent: '#eeb389', background: '#faf8f4', surface: '#ffffff', text: '#1d2624' },
      font: { heading: 'dm_sans', body: 'dm_sans' },
      layout: { hero: 'full', columns: 3, image: 'square', categories: 'tiles', radius: 14, header: 'inline', card: 'overlay', product: 'split', footer: 'dark' },
      style: { width: 'wide', search: 'icon', motion: 'fade' },
    },
    starter: (t) => build('nook', [
      ['banner', { ...hero(t, 'nook'), style: 'full', height: 'large', align: 'left', overlay: 30 }],
      ['collage', { title: t('starter.lookAround'), imageSide: 'left' }, collage(t)],
      ['product_grid', { title: t('starter.favourites'), limit: 6 }],
      ['image_text', { ...story(t, 'nook'), ...all(t), imageSide: 'right' }, undefined, { scheme: 'accent' }],
      ['categories', { title: t('starter.categories') }],
      ['columns', { title: t('starter.stepsTitle'), align: 'center' }, steps(t), { scheme: 'card', width: 'full' }],
    ]),
  },
  {
    // Jewellery counter: emerald and gold on ivory, small capitals and one product given the stage.
    id: 'gilt', template: 'fashion', industry: 'jewellery',
    theme: {
      colors: { primary: '#0f3b33', accent: '#cba25a', background: '#fbfaf6', surface: '#ffffff', text: '#16211e' },
      font: { heading: 'cormorant', body: 'inter' },
      layout: { hero: 'split', columns: 4, image: 'square', categories: 'chips', radius: 0, header: 'centered', card: 'plain', product: 'stacked', footer: 'dark' },
      style: { buttons: 'square', headingCase: 'upper', spacing: 'roomy', search: 'icon', motion: 'fade' },
    },
    starter: (t) => build('gilt', [
      ['banner', { ...hero(t, 'gilt'), style: 'full', height: 'large', align: 'left', overlay: 25 }, undefined, { width: 'full', space: 'none' }],
      ['product_grid', { title: t('starter.favourites'), limit: 4 }],
      ['image_text', { ...story(t, 'gilt'), ...all(t), imageSide: 'right' }, undefined, { scheme: 'primary', width: 'full' }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.more'), limit: 8, sort: 'name', view: 'slider' }],
      ['divider', { look: 'line' }],
      ['faq', { title: t('starter.faqTitle') }, questions(t)],
    ]),
  },
  {
    // Night mode: mint on near black, technical headings, compact bordered cards across a wide page.
    id: 'volt', template: 'electronics', industry: 'electronics',
    theme: {
      colors: { primary: '#7cf2c3', accent: '#8fb2ff', background: '#0d1015', surface: '#181d26', text: '#eef2f6' },
      font: { heading: 'space_grotesk', body: 'inter' },
      layout: { hero: 'split', columns: 4, image: 'square', categories: 'chips', radius: 8, header: 'inline', card: 'bordered', product: 'sticky', footer: 'columns' },
      style: { width: 'wide', spacing: 'normal', search: 'bar' },
    },
    starter: (t) => build('volt', [
      ['banner', { ...hero(t, 'volt'), style: 'full', height: 'large', align: 'left', overlay: 25 }],
      ['categories', { title: t('starter.categories') }],
      ['product_grid', { title: t('starter.favourites'), limit: 8 }],
      ['image_text', { ...story(t, 'volt'), ...all(t), imageSide: 'left' }, undefined, { scheme: 'card' }],
      ['columns', { title: t('starter.stepsTitle'), align: 'left' }, steps(t)],
      ['faq', { title: t('starter.faqTitle') }, questions(t)],
      ['whatsapp', chat(t), undefined, { scheme: 'primary' }],
    ]),
  },
];

/**
 * The document with a theme's look. The logo, the shop's own texts and pictures, social links, menu, footer,
 * pages, policies and modules stay, the shop's own design of cards, buttons and header makes way for the theme's (keptDesign: what of it is not a look); `starter` also replaces the home page's sections with the theme's own.
 */
export function applyTheme(doc: ShopDocument, preset: ShopThemePreset, { starter, t }: { starter: boolean; t: ShopThemeT }): ShopDocument {
  const { colors, font, layout, style } = preset.theme;
  return {
    ...doc, template: preset.template,
    theme: { ...doc.theme, colors: { ...colors }, font: { ...font }, layout: { ...layout }, style: { ...style }, design: keptDesign(doc.theme.design),
      // The uploaded font stays at hand, but the theme's own fonts are drawn.
      ...(doc.theme.ownFont && { ownFont: { ...doc.theme.ownFont, use: [] } }) },
    ...(starter && { sections: preset.starter(t) }),
  };
}

/** The share of a look's choices that are the same in both (0 to 1). */
function likeness(a: ResolvedShopTheme, b: ResolvedShopTheme): number {
  const same = [
    ...SHOP_COLOR_KEYS.map((key) => a.colors[key] === b.colors[key]),
    a.font.heading === b.font.heading, a.font.body === b.font.body,
    ...(Object.keys(SHOP_LAYOUT_OPTIONS) as (keyof typeof SHOP_LAYOUT_OPTIONS)[]).map((key) => a.layout[key] === b.layout[key]),
  ];
  return same.filter(Boolean).length / same.length;
}

/** The theme a shop uses, also after a few changes to it. Null when its look is the plain template or the shop's own. */
export function currentTheme(doc: ShopDocument): ShopThemePreset | null {
  const own = resolveTheme(doc.template, doc.theme);
  let best: ShopThemePreset | null = null;
  // At least two thirds the same, and closer to the theme than to the template it is built on.
  let score = Math.max(0.65, likeness(own, resolveTheme(doc.template, {})));
  for (const preset of SHOP_THEMES) {
    if (preset.template !== doc.template) continue;
    const now = likeness(own, resolveTheme(preset.template, preset.theme));
    if (now > score) { best = preset; score = now; }
  }
  return best;
}
