/**
 * Public shop templates and brand settings (store plan Phase 1).
 *
 * A template is one of our own layouts plus default colors and fonts; the
 * workspace stores only its choice and a small, fixed set of brand settings
 * (shop_storefronts.theme). Nothing here is customer code: every value is
 * validated to a fixed shape (hex colors, a font id from a fixed list, https
 * URLs or media library ids, short plain texts) before it is saved, and the
 * public pages render it through React, which escapes text. Client-safe (no
 * server imports), so the admin preview and the public pages share it.
 */

import { drawnDesign, readDesign, type BadgeDesign, type CardDesign, type DesignOf, type ShopDesign } from './shop-design';
import { colorValue, isSeeThrough, mix, PALETTE_KEYS, plainColor, solidOn } from './shop-color-value';
import { buttonFit, designCssVars } from './shop-design-css';

export const SHOP_TEMPLATE_IDS = ['wellness', 'fashion', 'beauty', 'food', 'grocery', 'electronics'] as const;
export type ShopTemplateId = (typeof SHOP_TEMPLATE_IDS)[number];
export const isShopTemplateId = (value: unknown): value is ShopTemplateId =>
  typeof value === 'string' && (SHOP_TEMPLATE_IDS as readonly string[]).includes(value);

/**
 * Font choices. Ten open-licence (SIL OFL 1.1) families, served as woff2 from
 * our own origin (src/app/fonts/shop, loaded by components/shop-public/shop-fonts.ts
 * on the public shop and the theme editor only). The app's CSP allows fonts
 * only from our own origin, so a shop never loads a web font from another
 * site. Each stack names the self-hosted family first, then system fallbacks.
 */
const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const SERIF = 'Georgia, Cambria, "Times New Roman", Times, ui-serif, serif';
const MONO = 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace';
export const SHOP_FONTS = {
  inter: `ShopInter, ${SANS}`,
  manrope: `ShopManrope, ${SANS}`,
  dm_sans: `ShopDmSans, ${SANS}`,
  poppins: `ShopPoppins, ${SANS}`,
  nunito: `ShopNunito, ui-rounded, ${SANS}`,
  space_grotesk: `ShopSpaceGrotesk, ${SANS}`,
  playfair: `ShopPlayfair, ${SERIF}`,
  lora: `ShopLora, ${SERIF}`,
  cormorant: `ShopCormorant, ${SERIF}`,
  jetbrains_mono: `ShopJetBrainsMono, ${MONO}`,
  // Ids saved before the self-hosted fonts: still valid, drawn with the nearest new family, not offered in the picker.
  modern: `ShopInter, ${SANS}`,
  humanist: `ShopManrope, ${SANS}`,
  rounded: `ShopNunito, ui-rounded, ${SANS}`,
  classic: `ShopLora, ${SERIF}`,
  elegant: `ShopPlayfair, ${SERIF}`,
  technical: `ShopJetBrainsMono, ${MONO}`,
} as const;
export type ShopFontId = keyof typeof SHOP_FONTS;
const LEGACY_FONT_IDS: readonly ShopFontId[] = ['modern', 'humanist', 'rounded', 'classic', 'elegant', 'technical'];
/** The fonts the editor offers (legacy ids stay valid but are not offered). */
export const SHOP_FONT_IDS = (Object.keys(SHOP_FONTS) as ShopFontId[]).filter((id) => !LEGACY_FONT_IDS.includes(id));
export const isFontId = (value: unknown): value is ShopFontId => typeof value === 'string' && Object.hasOwn(SHOP_FONTS, value);

export interface ShopColors {
  primary: string;
  accent: string;
  background: string;
  surface: string;
  text: string;
}
export const SHOP_COLOR_KEYS = PALETTE_KEYS;

export interface ShopLayout {
  /** Home banner: image beside the text, image behind it, or text only on a color band. */
  hero: 'split' | 'full' | 'band';
  /** Product cards per row on wide screens (phones always show two). */
  columns: 3 | 4;
  /** Product image shape. */
  image: 'square' | 'portrait';
  /** Categories as small chips or as large tiles. */
  categories: 'chips' | 'tiles';
  /** Corner radius in px for cards and buttons. */
  radius: number;
  /**
   * Header: logo centred with the menu below, logo left with the menu inline,
   * minimal with the search first, or a bold color band.
   */
  header: 'centered' | 'inline' | 'minimal' | 'band';
  /**
   * Product card: image with the name below, a bordered card with quick add,
   * name and price over the image, or a compact row with a + button.
   */
  card: 'plain' | 'bordered' | 'overlay' | 'row';
  /**
   * Product page: gallery left and details right, a full-width gallery with
   * details below, details that stay in view while the gallery scrolls, or a compact page.
   */
  product: 'split' | 'stacked' | 'sticky' | 'compact';
  /** Footer: link columns, a centred minimal footer, or a dark band. */
  footer: 'columns' | 'centered' | 'dark';
}

/** Every layout choice the editor offers, as validated (a template sets the default for each). */
export const SHOP_LAYOUT_OPTIONS = {
  hero: ['split', 'full', 'band'],
  columns: [3, 4],
  image: ['square', 'portrait'],
  categories: ['chips', 'tiles'],
  radius: [0, 4, 8, 14, 20, 28],
  header: ['centered', 'inline', 'minimal', 'band'],
  card: ['plain', 'bordered', 'overlay', 'row'],
  product: ['split', 'stacked', 'sticky', 'compact'],
  footer: ['columns', 'centered', 'dark'],
} as const satisfies { [K in keyof ShopLayout]: readonly ShopLayout[K][] };

/** Finishing touches on top of the layout. The first option of each is how a shop looks without any setting. */
export const SHOP_STYLE_OPTIONS = {
  /** Width of the page's content on wide screens. */
  width: ['normal', 'wide'],
  /** Button corners: the theme's corner radius, square, or fully rounded. */
  buttons: ['theme', 'square', 'pill'],
  headingSize: ['normal', 'small', 'large'],
  headingCase: ['normal', 'upper'],
  /** Space between the sections of a page. */
  spacing: ['normal', 'tight', 'roomy'],
  /** Product search: a bar under the header, an icon in it, or neither. The search page itself stays. */
  search: ['bar', 'icon', 'none'],
  /** Sections fade in as the buyer scrolls (never with reduced motion). */
  motion: ['none', 'fade'],
  /** The header stays at the top while the buyer scrolls, scrolls away with the page, or goes away going down and comes back going up. */
  headerStick: ['always', 'no', 'up'],
  /** The header lies see-through over the home page's first section when that runs to the edges with a picture or color of its own. */
  headerOver: ['no', 'first'],
  /** What a product card does under the pointer: nothing, rise, a closer picture, or the product's second picture. */
  cardHover: ['none', 'lift', 'zoom', 'second'],
} as const;
export type ShopStyle = { [K in keyof typeof SHOP_STYLE_OPTIONS]: (typeof SHOP_STYLE_OPTIONS)[K][number] };
const DEFAULT_STYLE = Object.fromEntries(Object.entries(SHOP_STYLE_OPTIONS).map(([key, options]) => [key, options[0]])) as ShopStyle;

export interface ShopTemplate {
  id: ShopTemplateId;
  colors: ShopColors;
  font: { heading: ShopFontId; body: ShopFontId };
  layout: ShopLayout;
}

export const SHOP_TEMPLATES: Record<ShopTemplateId, ShopTemplate> = {
  wellness: {
    id: 'wellness',
    colors: { primary: '#2f5d3a', accent: '#c8963e', background: '#f7f3ea', surface: '#ffffff', text: '#1f2a22' },
    font: { heading: 'lora', body: 'manrope' },
    layout: { hero: 'split', columns: 3, image: 'square', categories: 'tiles', radius: 14, header: 'inline', card: 'plain', product: 'split', footer: 'columns' },
  },
  fashion: {
    id: 'fashion',
    colors: { primary: '#111111', accent: '#b4232c', background: '#ffffff', surface: '#f5f5f4', text: '#111111' },
    font: { heading: 'playfair', body: 'inter' },
    layout: { hero: 'full', columns: 4, image: 'portrait', categories: 'chips', radius: 0, header: 'centered', card: 'overlay', product: 'sticky', footer: 'centered' },
  },
  beauty: {
    id: 'beauty',
    colors: { primary: '#9d3c62', accent: '#e8b4a0', background: '#fdf6f4', surface: '#ffffff', text: '#3a2230' },
    font: { heading: 'cormorant', body: 'dm_sans' },
    layout: { hero: 'split', columns: 4, image: 'portrait', categories: 'chips', radius: 20, header: 'centered', card: 'plain', product: 'stacked', footer: 'columns' },
  },
  food: {
    id: 'food',
    colors: { primary: '#a4471c', accent: '#f2b33d', background: '#fff8ef', surface: '#ffffff', text: '#3b2414' },
    font: { heading: 'poppins', body: 'nunito' },
    layout: { hero: 'full', columns: 3, image: 'square', categories: 'tiles', radius: 18, header: 'band', card: 'bordered', product: 'stacked', footer: 'dark' },
  },
  grocery: {
    id: 'grocery',
    colors: { primary: '#1d7a3e', accent: '#f6c445', background: '#f4f8f2', surface: '#ffffff', text: '#16261b' },
    font: { heading: 'poppins', body: 'inter' },
    layout: { hero: 'band', columns: 4, image: 'square', categories: 'tiles', radius: 10, header: 'minimal', card: 'row', product: 'compact', footer: 'columns' },
  },
  electronics: {
    id: 'electronics',
    colors: { primary: '#1f4fd8', accent: '#00b3a4', background: '#f3f5f9', surface: '#ffffff', text: '#0f172a' },
    font: { heading: 'space_grotesk', body: 'inter' },
    layout: { hero: 'band', columns: 4, image: 'square', categories: 'chips', radius: 8, header: 'inline', card: 'bordered', product: 'sticky', footer: 'dark' },
  },
};

/** An image: an https URL, or `media:<uuid>` for the workspace media library. */
export type ShopImageRef = string;

export interface ShopSocial {
  instagram: string | null;
  facebook: string | null;
  youtube: string | null;
  /** Stored only where the shop has one. */
  x?: string;
  pinterest?: string;
  linkedin?: string;
  telegram?: string;
  tiktok?: string;
  threads?: string;
  /** A channel, not a chat. */
  whatsapp?: string;
  /** Any https address, shown by its host (socialName). */
  link?: string;
}
/** Every profile a shop can link to, in the order they are shown, by the name buyers know. */
export const SOCIAL_NAMES = {
  instagram: 'Instagram', facebook: 'Facebook', youtube: 'YouTube', x: 'X', pinterest: 'Pinterest', linkedin: 'LinkedIn', telegram: 'Telegram',
  tiktok: 'TikTok', threads: 'Threads', whatsapp: 'WhatsApp', link: 'Link',
} as const satisfies Record<keyof ShopSocial, string>;
export const SOCIAL_KEYS = Object.keys(SOCIAL_NAMES) as (keyof ShopSocial)[];
/** What a link is called: the free one by the host it leads to, so buyers see where they go. */
export const socialName = (key: keyof ShopSocial, url?: string | null): string => (key === 'link' && url ? new URL(url).hostname.replace(/^www\./, '') : SOCIAL_NAMES[key]);

/** What the workspace stores (shop_storefronts.theme). Every field is optional; null means the template default. */
export interface ShopThemeSettings {
  colors: Partial<ShopColors>;
  /** `sub` (small headings and the names on cards) and `accent` (badges and the announcement): without them those keep their usual font. */
  font: { heading?: ShopFontId; body?: ShopFontId; sub?: ShopFontId; accent?: ShopFontId };
  logo: ShopImageRef | null;
  banner: ShopImageRef | null;
  headline: string | null;
  subheadline: string | null;
  announcement: string | null;
  social: ShopSocial;
  /** Layout choices that differ from the template's. Absent when there are none. */
  layout?: Partial<ShopLayout>;
  /** Finishing touches that differ from the defaults. Absent when there are none. */
  style?: Partial<ShopStyle>;
  /** The shop's own design of cards, buttons, letters, header, windows and more (shop-design.ts). Absent when there is none. */
  design?: ShopDesign;
  /** Up to six colors of the owner's own, offered wherever a color is picked. Picking one takes its value. Absent when there are none. */
  ownColors?: OwnColor[];
  /** An uploaded font (backlog 297). Beside `font`, which stays what is drawn while the file loads or cannot be had. Absent when there is none. */
  ownFont?: OwnFont;
}

export const FONT_PLACES = ['heading', 'body', 'sub', 'accent'] as const;
export const OWN_FONT_NAME = 60;
/** `file`: media:<id> of a file that shop-font.ts stored. `name` is only what the builder calls it, never part of a style. `use`: where it is drawn. */
export interface OwnFont { file: string; name: string; use: (typeof FONT_PLACES)[number][] }
/** The one family name an uploaded font has in every style sheet. */
export const OWN_FONT_FAMILY = 'ShopOwnFont';

/** The most colors of the owner's own, and the longest name of one. */
export const OWN_COLORS = 6;
export const OWN_COLOR_NAME = 24;
export interface OwnColor { name: string; color: string }

/** How product cards look beyond the layout: the shop's own design, the color variables of a card with a background of its own, the currency's letters after its prices, and the old price before the new one, stars without the number of reviews or of another look, and the filters in use as links. `together` is for the block of suggested products, which is given the layout alone. */
export interface CardLook { card?: CardDesign; badge?: BadgeDesign; paint?: Record<string, string>; code?: true; oldFirst?: true; noCount?: true; stars?: DesignOf<'stars'>['look']; chips?: true; together?: DesignOf<'together'> }
/** The layout as drawn. Whatever draws product cards is given it, so the cards' own design goes along. */
export type DrawnLayout = ShopLayout & { look?: CardLook };

/** The theme a page renders: the template's defaults with the workspace's settings on top. */
export interface ResolvedShopTheme {
  template: ShopTemplateId;
  colors: ShopColors;
  font: { heading: ShopFontId; body: ShopFontId; sub?: ShopFontId; accent?: ShopFontId };
  ownFont?: OwnFont;
  layout: DrawnLayout;
  style: ShopStyle;
  design?: ShopDesign;
  logo: ShopImageRef | null;
  banner: ShopImageRef | null;
  headline: string | null;
  subheadline: string | null;
  announcement: string | null;
  social: ShopSocial;
}

export const SHOP_TEXT_LIMITS = { headline: 80, subheadline: 200, announcement: 120 } as const;

export const EMPTY_THEME: ShopThemeSettings = {
  colors: {}, font: {}, logo: null, banner: null, headline: null, subheadline: null, announcement: null,
  social: { instagram: null, facebook: null, youtube: null },
};

export class ShopThemeError extends Error {
  constructor(readonly field: string) {
    super(`invalid shop theme field: ${field}`);
    this.name = 'ShopThemeError';
  }
}

export const MEDIA_REF = /^media:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SOCIAL_HOSTS: Record<Exclude<keyof ShopSocial, 'link'>, RegExp> = {
  instagram: /^(www\.)?instagram\.com$/,
  facebook: /^(www\.|m\.)?facebook\.com$/,
  youtube: /^(www\.|m\.)?youtube\.com$|^youtu\.be$/,
  x: /^(www\.|mobile\.)?(x|twitter)\.com$/,
  pinterest: /^([a-z]{2}\.|www\.)?pinterest\.com$|^pin\.it$/,
  linkedin: /^([a-z]{2}\.|www\.)?linkedin\.com$/,
  telegram: /^t\.me$|^telegram\.me$/,
  tiktok: /^(www\.|m\.|vm\.|vt\.)?tiktok\.com$/,
  threads: /^(www\.)?threads\.(com|net)$/,
  whatsapp: /^(www\.)?whatsapp\.com$/,
};
const WHATSAPP_CHANNEL = /^\/channel\/[A-Za-z0-9]+\/?$/;

/** A plain https URL without credentials, at most 500 characters, or null. */
export function safeHttpsUrl(value: unknown, host?: RegExp): string | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (host && !host.test(url.hostname.toLowerCase())) return null;
    // Letters outside plain Latin grow when written as an address; what is stored has to pass this same check when it is read back.
    const text = url.toString();
    return text.length > 500 ? null : text;
  } catch {
    return null;
  }
}

/** An image ref as stored: an https URL or media:<uuid>. */
export function parseImageRef(value: unknown, field: string): ShopImageRef | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && MEDIA_REF.test(value.trim().toLowerCase())) return value.trim().toLowerCase();
  const url = safeHttpsUrl(value);
  if (!url) throw new ShopThemeError(field);
  return url;
}

/** A color as stored (shop-color-value.ts), or null for the automatic one. `plain`: #rrggbb alone. */
export function parseColor(value: unknown, field: string, plain = false): string | null {
  if (value === null || value === undefined || value === '') return null;
  const color = plain ? plainColor(value) : colorValue(value);
  if (!color) throw new ShopThemeError(field);
  return color;
}

/** The media library id of an image ref, or null for a URL. */
export const mediaIdOf = (ref: ShopImageRef | null): string | null => (ref && ref.startsWith('media:') ? ref.slice(6) : null);

export function plainText(value: unknown, max: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ShopThemeError(field);
  // Control characters and half emoji (a text cut in the middle of one) out, also what turns letters around, whitespace folded; React escapes the rest on render.
  const text = value.replace(/[\p{Surrogate}\u202d\u202e]/gu, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > max) throw new ShopThemeError(field);
  return text || null;
}

/** The chosen options of a fixed option table; unknown keys are dropped, an unknown option throws, nothing chosen is undefined. */
function parseOptions<T>(raw: unknown, options: Record<string, readonly (string | number)[]>, path: string): Partial<T> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number> = {};
  for (const [key, allowed] of Object.entries(options)) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === null || value === undefined || value === '') continue;
    if (!allowed.includes(value as string | number)) throw new ShopThemeError(`${path}.${key}`);
    out[key] = value as string | number;
  }
  return Object.keys(out).length ? out as Partial<T> : undefined;
}

/** One of the shop's links, made safe; null when it does not lead where its name says. */
function socialUrl(key: keyof ShopSocial, value: unknown): string | null {
  const url = safeHttpsUrl(value, key === 'link' ? undefined : SOCIAL_HOSTS[key]);
  return url && (key !== 'whatsapp' || WHATSAPP_CHANNEL.test(new URL(url).pathname)) ? url : null;
}

function parseOwnFont(raw: unknown): OwnFont | undefined {
  if (raw === null || raw === undefined) return undefined;
  const { file, name, use } = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof file !== 'string' || !MEDIA_REF.test(file)) throw new ShopThemeError('ownFont.file');
  if (!Array.isArray(use)) throw new ShopThemeError('ownFont.use');
  return { file, name: plainText(name, OWN_FONT_NAME, 'ownFont.name') ?? '', use: FONT_PLACES.filter((place) => use.includes(place)) };
}

/** Validate brand settings from the admin form. Unknown keys are dropped; a bad value throws ShopThemeError. */
export function parseThemeSettings(input: unknown): ShopThemeSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ShopThemeError('theme');
  const raw = input as Record<string, unknown>;
  const colors: Partial<ShopColors> = {};
  const rawColors = raw.colors && typeof raw.colors === 'object' ? raw.colors as Record<string, unknown> : {};
  for (const key of SHOP_COLOR_KEYS) {
    const color = parseColor(rawColors[key], `colors.${key}`, true);
    if (color) colors[key] = color;
  }
  const given = raw.ownColors ?? [];
  if (!Array.isArray(given) || given.length > OWN_COLORS) throw new ShopThemeError('ownColors');
  // A name may still be empty: it is typed in the builder.
  const ownColors = given.map((entry, i): OwnColor => {
    const { name, color } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const plain = plainColor(color);
    if (!plain) throw new ShopThemeError(`ownColors.${i}.color`);
    return { name: plainText(name, OWN_COLOR_NAME, `ownColors.${i}.name`) ?? '', color: plain };
  });
  const rawFont = raw.font && typeof raw.font === 'object' ? raw.font as Record<string, unknown> : {};
  const font: ShopThemeSettings['font'] = {};
  for (const key of FONT_PLACES) {
    const value = rawFont[key];
    if (value === null || value === undefined || value === '') continue;
    if (!isFontId(value)) throw new ShopThemeError(`font.${key}`);
    font[key] = value;
  }
  const ownFont = parseOwnFont(raw.ownFont);
  const rawSocial = raw.social && typeof raw.social === 'object' ? raw.social as Record<string, unknown> : {};
  const social = { instagram: null, facebook: null, youtube: null } as ShopSocial;
  for (const key of SOCIAL_KEYS) {
    const value = rawSocial[key];
    if (value === null || value === undefined || value === '') continue;
    const url = socialUrl(key, value);
    if (!url) throw new ShopThemeError(`social.${key}`);
    social[key] = url;
  }
  const layout = parseOptions<ShopLayout>(raw.layout, SHOP_LAYOUT_OPTIONS, 'layout');
  const style = parseOptions<ShopStyle>(raw.style, SHOP_STYLE_OPTIONS, 'style');
  const design = readDesign(raw.design, (path) => { throw new ShopThemeError(path); });
  return {
    ...(layout && { layout }), ...(style && { style }), ...(design && { design }), ...(ownColors.length && { ownColors }), ...(ownFont && { ownFont }),
    colors, font, social,
    logo: parseImageRef(raw.logo, 'logo'),
    banner: parseImageRef(raw.banner, 'banner'),
    headline: plainText(raw.headline, SHOP_TEXT_LIMITS.headline, 'headline'),
    subheadline: plainText(raw.subheadline, SHOP_TEXT_LIMITS.subheadline, 'subheadline'),
    announcement: plainText(raw.announcement, SHOP_TEXT_LIMITS.announcement, 'announcement'),
  };
}

/** The database holds 8,192 bytes of theme (pg_column_size), measured when the shop is published. */
export const THEME_BYTES = 8_000;

/** At least what a value takes as jsonb: four bytes for each key, each value and each list, and the words in UTF-8. */
export function jsonbBytes(value: unknown): number {
  const size = (v: unknown): number => {
    if (typeof v === 'string') return new TextEncoder().encode(v).length;
    if (typeof v === 'number') return 15;
    if (!v || typeof v !== 'object') return 0;
    const inside = Array.isArray(v) ? v.map((x) => 4 + size(x)) : Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => 8 + size(k) + size(x));
    return inside.reduce((sum, n) => sum + n, 4 + 3);
  };
  return 4 + size(value);
}

/** Refuses a theme that could be kept as a draft but not published. Only for saving: what is stored is always read. */
export function checkThemeSize(theme: ShopThemeSettings): void {
  if (jsonbBytes(theme) > THEME_BYTES) throw new ShopThemeError('theme');
}

/** Stored settings read back leniently: anything that no longer validates is dropped, never rendered. */
export function readThemeSettings(stored: unknown): ShopThemeSettings {
  try {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return parseThemeSettings(stored);
    // Of the shop's own design and its links only the one value is lost, not the whole theme: the builder draws a link while it is typed.
    const own: Record<string, unknown> = { ...stored };
    if ('design' in own) own.design = readDesign(own.design);
    try { parseOwnFont(own.ownFont); } catch { delete own.ownFont; }
    if (own.social && typeof own.social === 'object') {
      const links = own.social as Record<string, unknown>;
      own.social = Object.fromEntries(SOCIAL_KEYS.map((key) => [key, socialUrl(key, links[key])]));
    }
    return parseThemeSettings(own);
  } catch {
    return EMPTY_THEME;
  }
}

/** The colors inside a product card with colors of its own, when the card lies on `behind`. */
function cardPaint(design: ShopDesign, colors: ShopColors, behind: string): Record<string, string> | undefined {
  const { fill, text } = design.card ?? {};
  if (!fill && !text) return undefined;
  const back = solidOn(fill ?? colors.surface, behind), onCard = paintedColors(colors, [back], text ?? null);
  return { ...colorCssVars({ ...onCard, surface: back }), ...buttonFit({ ...design, card: undefined }, onCard) };
}

/** The theme for what is drawn on `behind`: see-through cards take on some of it, so the colors in them are chosen again. */
export function themeOn(theme: ResolvedShopTheme, behind: string): ResolvedShopTheme {
  const { design, layout, colors } = theme, card = design?.card;
  if (!card || behind === colors.background) return theme;
  const painted = !!card.fill && isSeeThrough(card.fill), own = cardButton(design, colors, layout.card, behind);
  const button = own && own.buttonFill && isSeeThrough(own.buttonFill) ? own : undefined;
  if (!painted && !button) return theme;
  return { ...theme, layout: { ...layout, look: { ...layout.look, ...(painted && { paint: cardPaint(design, colors, behind) }), ...(button && { card: { ...card, ...button } }) } } };
}

/** A badge with the color of its words: a see-through one lies on a photo nobody knows, so it counts as on the page. */
const drawnBadge = (badge: BadgeDesign, page: string): BadgeDesign => ({
  ...badge,
  ...(badge.saleFill && isSeeThrough(badge.saleFill) && { saleText: badge.saleText ?? readableOn(solidOn(badge.saleFill, page)) }),
  ...(badge.soldFill && isSeeThrough(badge.soldFill) && { soldText: badge.soldText ?? readableOn(solidOn(badge.soldFill, page)) }),
});

/**
 * The colors of the button on a card that lies on `behind`, when the shop chose one of them. Words without a color behind them keep the one
 * they were chosen on, whatever section they come to. On a see-through color, words that could not be read there are chosen again; on a
 * photo nobody knows it is made solid.
 */
export function cardButton(design: ShopDesign, colors: ShopColors, look: ShopLayout['card'], behind: string): Pick<CardDesign, 'buttonFill' | 'buttonText'> | undefined {
  const { fill: cardFill, buttonFill, buttonText } = design.card ?? {};
  if (!buttonFill && !buttonText) return undefined;
  const fill = buttonFill ?? design.main?.fill ?? colors.primary;
  if (!isSeeThrough(fill)) return { buttonFill: fill, buttonText: buttonText ?? readableOn(fill) };
  if (look === 'overlay') { const solid = solidOn(fill, colors.surface); return { buttonFill: solid, buttonText: buttonText ?? readableOn(solid) }; }
  const surface = behind === colors.background ? colors.surface : paintedColors(colors, [behind], null).surface;
  const back = solidOn(fill, cardFill ? solidOn(cardFill, behind) : look === 'plain' ? behind : surface);
  return { buttonFill: fill, buttonText: buttonText && (behind === colors.background || contrastRatio(buttonText, back) >= 3) ? buttonText : readableOn(back) };
}

/** An extra place that only the uploaded font was chosen for has the heading's or the text's font behind it. */
function behindOwnFont({ font, ownFont }: ShopThemeSettings, base: ShopTemplate): Pick<ShopThemeSettings['font'], 'sub' | 'accent'> {
  const use = ownFont?.use ?? [];
  return { ...(use.includes('sub') && !font.sub && { sub: font.heading ?? base.font.heading }), ...(use.includes('accent') && !font.accent && { accent: font.body ?? base.font.body }) };
}

/** The one place where the design's colors that follow the palette become colors to draw with. */
export function resolveTheme(template: unknown, stored: unknown): ResolvedShopTheme {
  const base = SHOP_TEMPLATES[isShopTemplateId(template) ? template : 'wellness'];
  const settings = readThemeSettings(stored);
  const colors = { ...base.colors, ...settings.colors };
  const design = settings.design && drawnDesign(settings.design, colors);
  const paint = design && cardPaint(design, colors, colors.background);
  const look: CardLook | undefined = design?.card || design?.badge || design?.prices?.code || design?.prices?.oldFirst || design?.stars?.count || design?.stars?.look || design?.fields?.chips || design?.together ? {
    ...(design.card && { card: { ...design.card, ...cardButton(design, colors, settings.layout?.card ?? base.layout.card, colors.background) } }), ...(design.badge && { badge: drawnBadge(design.badge, colors.background) }), ...(paint && { paint }),
    ...(design.prices?.code && { code: true }), ...(design.prices?.oldFirst && { oldFirst: true }), ...(design.stars?.count && { noCount: true }), ...(design.stars?.look && { stars: design.stars.look }), ...(design.fields?.chips && { chips: true }), ...(design.together && { together: design.together }),
  } : undefined;
  return {
    template: base.id,
    colors,
    font: { heading: settings.font.heading ?? base.font.heading, body: settings.font.body ?? base.font.body,
      ...(settings.font.sub && { sub: settings.font.sub }), ...(settings.font.accent && { accent: settings.font.accent }), ...behindOwnFont(settings, base) },
    ...(settings.ownFont?.use.length && { ownFont: settings.ownFont }),
    layout: { ...base.layout, ...settings.layout, ...(look && { look }) },
    style: { ...DEFAULT_STYLE, ...settings.style }, ...(design && { design }),
    logo: settings.logo, banner: settings.banner, headline: settings.headline, subheadline: settings.subheadline,
    announcement: settings.announcement, social: settings.social,
  };
}

/** WCAG relative luminance of a #rrggbb color; of a see-through one without its opacity. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio (1 to 21) of color `a` on color `b`. A see-through `a` is laid over `b`; what `b` lies on has to be mixed in before, or counts as white. */
export function contrastRatio(a: string, b: string): number {
  const under = solidOn(b, '#ffffff');
  const [hi, lo] = [luminance(solidOn(a, under)), luminance(under)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on `hex` (button text on the brand color). A see-through color has to be laid on what is behind it before. */
export function readableOn(hex: string): '#000000' | '#ffffff' {
  const l = luminance(colorValue(hex)?.startsWith('#') ? hex : '#000000');
  return (1.05) / (l + 0.05) >= (l + 0.05) / 0.05 ? '#ffffff' : '#000000';
}

/** Color schemes a section can use, all made from the shop's own five colors. */
export const SHOP_SCHEMES = ['page', 'card', 'primary', 'accent', 'dark'] as const;
export type ShopScheme = (typeof SHOP_SCHEMES)[number];

/** The colors inside a section of `scheme`: its background, text, cards and buttons always stay readable on each other. */
export function schemeColors(colors: ShopColors, scheme: ShopScheme): ShopColors {
  if (scheme === 'page') return colors;
  if (scheme === 'card') return { ...colors, background: colors.surface, surface: colors.background };
  const background = scheme === 'primary' ? colors.primary : scheme === 'accent' ? colors.accent : colors.text;
  const text = scheme === 'dark' && contrastRatio(background, colors.background) >= 4.5 ? colors.background : readableOn(background);
  const button = [colors.accent, colors.primary, colors.background].find((c) => c !== background && contrastRatio(c, background) >= 3) ?? text;
  return { background, text, surface: mixHex(background, text, 0.08), primary: button, accent: button };
}

/** `a` with `share` (0 to 1) of `b` mixed in; a see-through `b` counts as it looks on `a`. */
export const mixHex = (a: string, b: string, share: number): string => mix(a, solidOn(b, a), share);

/** The colors inside a box painted with `backs` (two when they run into each other), made the way schemeColors does: cards, buttons and words stay readable on all of it. See-through ones lie on the page. */
export function paintedColors(colors: ShopColors, given: string[], words: string | null): ShopColors {
  const backs = given.map((back) => solidOn(back, colors.background));
  const least = (c: string) => Math.min(...backs.map((back) => contrastRatio(c, back)));
  const text = words ?? (least('#ffffff') >= least('#000000') ? '#ffffff' : '#000000');
  const background = backs.length > 1 ? mixHex(backs[0], backs[1], 0.5) : backs[0];
  const own = [colors.primary, colors.accent, colors.background], ink = solidOn(text, background);
  // The main color is also used for words (prices), the second one only for buttons.
  return {
    background, text, surface: mixHex(background, text, 0.08),
    primary: own.find((c) => least(c) >= 4.5) ?? ink, accent: [colors.accent, ...own].find((c) => least(c) >= 3) ?? ink,
  };
}

/** The color variables of a set of shop colors (validated hex values). */
export function colorCssVars(colors: ShopColors): Record<string, string> {
  return {
    '--shop-primary': colors.primary,
    '--shop-on-primary': readableOn(colors.primary),
    '--shop-accent': colors.accent,
    '--shop-on-accent': readableOn(colors.accent),
    '--shop-bg': colors.background,
    '--shop-surface': colors.surface,
    '--shop-text': colors.text,
  };
}

/** The families of one place: the shop's own font first where it is used, then the chosen one. Undefined where neither is. */
function fontStack({ font, ownFont }: ResolvedShopTheme, place: (typeof FONT_PLACES)[number]): string | undefined {
  const chosen = font[place];
  return chosen && (ownFont?.use.includes(place) ? `${OWN_FONT_FAMILY}, ${SHOP_FONTS[chosen]}` : SHOP_FONTS[chosen]);
}

/** CSS custom properties for a resolved theme (values are validated hex colors and fixed font stacks). */
export function themeCssVars(theme: ResolvedShopTheme): Record<string, string> {
  const headingScale = theme.style.headingSize === 'small' ? '0.85' : theme.style.headingSize === 'large' ? '1.2' : '1';
  return {
    ...colorCssVars(theme.colors),
    '--shop-radius': `${theme.layout.radius}px`,
    '--shop-button-radius': theme.style.buttons === 'square' ? '0px' : theme.style.buttons === 'pill' ? '999px' : `${theme.layout.radius}px`,
    '--shop-width': theme.style.width === 'wide' ? '84rem' : '72rem',
    '--shop-heading-scale': headingScale,
    '--shop-heading-case': theme.style.headingCase === 'upper' ? 'uppercase' : 'none',
    '--shop-font-heading': fontStack(theme, 'heading')!,
    '--shop-font-body': fontStack(theme, 'body')!,
    ...(fontStack(theme, 'sub') && { '--shop-font-sub': fontStack(theme, 'sub')! }),
    ...(fontStack(theme, 'accent') && { '--shop-font-accent': fontStack(theme, 'accent')! }),
    ...designCssVars(theme.design, Number(headingScale), theme.colors),
  };
}

// ---------------------------------------------------------------------------
// Handles

export const SHOP_HANDLE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
/** Handles that would read as ours, not the shop's. */
const RESERVED_HANDLES = new Set(['admin', 'api', 'app', 'bodhinox', 'help', 'login', 'shop', 'store', 'support', 'www', 'static', 'assets']);

export function normaliseHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const handle = value.trim().toLowerCase();
  if (!SHOP_HANDLE.test(handle) || handle.includes('--') || RESERVED_HANDLES.has(handle)) return null;
  return handle;
}

/** A suggested handle from the business name ("Kumar's Ayurveda" -> "kumars-ayurveda"). */
export function suggestHandle(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/g, '');
  return normaliseHandle(base) ?? normaliseHandle(`${base}-shop`) ?? 'my-shop';
}

export const PUBLIC_SHOP_PATH = '/s/';
