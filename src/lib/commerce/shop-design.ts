/**
 * The shop's own design of its product cards, buttons, badges, letters, header, product options, form fields, windows, cart and small
 * things (`theme.design`), beyond the ready looks of shop-templates.ts. A fixed table of fields says what can be set; only what a shop set is stored, and a shop that set nothing is
 * drawn as it always was. Values are pixels in a range, colors (shop-color-value.ts), fixed options, and the pictures and links the rest of
 * the shop takes, never customer code. Client-safe; shop-templates.ts reads it, so what comes from there is only used inside functions.
 */
import { colorValue, resolveColor, type Palette } from './shop-color-value';
import { SHOP_PATH } from './shop-paths';
import { parseImageRef, plainText, safeHttpsUrl } from './shop-templates';

/** The words a product card can show, under (or over, or beside) its photo. The photo and the button have their own places. */
export const CARD_PARTS = ['category', 'name', 'rating', 'price', 'colors'] as const;
export type CardPart = (typeof CARD_PARTS)[number];
/** What each look of a card shows when the shop did not choose. */
export const USUAL_PARTS = {
  plain: ['name', 'rating', 'price'], bordered: ['name', 'rating', 'price'], row: ['name', 'price'], overlay: ['name', 'price'],
} as const satisfies Record<string, readonly CardPart[]>;

export type DesignField =
  | { kind: 'color' }
  | { kind: 'px'; min: number; max: number }
  | { kind: 'pick'; options: readonly string[] }
  | { kind: 'on' }
  /** An https address or `media:<uuid>`, like the logo. Never part of the style sheet. */
  | { kind: 'image' }
  /** A path of the shop or an https address, like any button's link. */
  | { kind: 'link' }
  /** One short line in the owner's words, drawn as plain text. Never part of the style sheet. */
  | { kind: 'words'; max: number }
  /** The words of a card in their order; those left out are not shown. The name is always there: it is what the card's link is called. */
  | { kind: 'parts' };

const color = { kind: 'color' } as const;
const on = { kind: 'on' } as const;
const image = { kind: 'image' } as const;
const px = <A extends number, B extends number>(min: A, max: B) => ({ kind: 'px', min, max }) as const;
const pick = <const T extends readonly string[]>(...options: T) => ({ kind: 'pick', options }) as const;

const LEADING = ['tight', 'normal', 'loose'] as const;
const SPACING = ['tight', 'normal', 'wide', 'wider'] as const;
const CASES = ['normal', 'upper'] as const;
/** The last two only count where the shop chose them (theme.font); without one the text keeps its usual font. */
const FONTS = ['body', 'heading', 'sub', 'accent'] as const;
const SHADOW = ['none', 'soft', 'medium', 'strong'] as const;
/** A filled button ("main") and one with only an edge ("second"). The size of a button is not a choice: it stays easy to press. */
const button = {
  fill: color, text: color, border: px(0, 6), borderColor: color, corners: px(0, 40),
  font: pick(...FONTS), letterCase: pick(...CASES), spacing: pick(...SPACING),
  /** Backlog 297. "hard": a second edge behind it, without blur. */
  shadow: pick(...SHADOW, 'hard'),
};
/** What opens over the page. Its own colors are always solid: nobody knows what is behind it. */
const over = { fill: color, text: color, border: px(0, 6), borderColor: color, corners: px(0, 40), shadow: pick(...SHADOW) };

/** Everything that can be set. A field that is not set leaves what the shop's theme does. */
export const SHOP_DESIGN = {
  card: {
    parts: { kind: 'parts' },
    /** Wins over the card's look and the lists' quick add. */
    button: pick('show', 'hide'),
    /** A product with something to choose: its button opens a window with the options instead of the product's page. */
    view: on,
    align: pick('left', 'center', 'right'),
    /** Between the words, and around them. */
    gap: px(0, 32), pad: px(0, 32),
    fill: color, text: color, border: px(0, 8), borderColor: color, corners: px(0, 40), shadow: pick(...SHADOW),
    photoPad: px(0, 24), photoCorners: px(0, 40),
    /** On phones the photos of a product are swiped on its card; for the looks with the photo above the words. */
    swipe: on,
    /** The whole photo on a quiet color instead of one that fills its frame. Not where the photo is behind the words. */
    fit: pick('whole'),
    /** The same on wide screens, with arrows under the mouse. Only together with `swipe`. */
    swipeWide: on,
    /** The button on the card, apart from the other main buttons, and whether phones have it. */
    buttonFill: color, buttonText: color, buttonPhone: pick('hide'),
    /** The colors of a product: like the circles of its page (`circles`), or as small photos where the variants have one. */
    dots: pick('same', 'photo'),
    /** Between the cards of a list, and around a whole page of them. Less of it on phones. */
    across: px(0, 48), down: px(0, 80), around: px(0, 100),
    nameSize: px(12, 28), nameWeight: pick('normal', 'medium', 'bold'), priceSize: px(12, 28), priceColor: color,
  },
  main: button,
  second: button,
  badge: {
    place: pick('top-left', 'top-right', 'bottom-left', 'bottom-right'), corners: px(0, 20), letterCase: pick(...CASES),
    saleFill: color, saleText: color, soldFill: color, soldText: color,
  },
  /** Sizes are those on a computer; large ones get smaller on phones by themselves. */
  text: {
    bannerSize: px(24, 120), bannerLeading: pick(...LEADING), bannerSpacing: pick(...SPACING),
    titleSize: px(18, 80), titleLeading: pick(...LEADING), titleSpacing: pick(...SPACING),
    sectionSize: px(16, 64), sectionLeading: pick(...LEADING), sectionSpacing: pick(...SPACING),
    smallSize: px(14, 40), smallLeading: pick(...LEADING), smallSpacing: pick(...SPACING),
    bodySize: px(14, 20), bodyLeading: pick(...LEADING), bodySpacing: pick(...SPACING),
    bannerFont: pick(...FONTS), bannerCase: pick(...CASES), titleFont: pick(...FONTS), titleCase: pick(...CASES),
    sectionFont: pick(...FONTS), sectionCase: pick(...CASES), smallFont: pick(...FONTS), smallCase: pick(...CASES),
  },
  header: {
    /** On a look that puts search first these two do nothing. */
    logo: pick('left', 'center'), menu: pick('left', 'center', 'right', 'below'),
    height: px(48, 140), logoSize: px(20, 100),
    fill: color, text: color, border: px(0, 6), borderColor: color,
    /** See-through over a wide first section on the other pages too (the home page has `style.headerOver`). */
    over: on,
    /** Instead of a smaller `logoSize`. */
    logoPhone: px(20, 80),
    /** Takes the logo's place while the header is see-through and its words are light. */
    lightLogo: image,
    /** The button of the folded menu: the side of the row it stands on. */
    phoneMenu: pick('left', 'right'),
    /** Account, search and cart as words where there is room for them; on narrower screens they stay icons. */
    tools: pick('words'),
    /** Instead of the number of items in the cart. */
    cartCount: pick('dot'),
    menuSize: px(14, 22), menuCase: pick(...CASES),
    /** The links that open from the menu. */
    openSize: px(14, 22),
    /** The row of the menu: below the logo on computers, and the one on phones. */
    rowFill: color, rowText: color,
    /** On phones, a row of the menu's links under the header that can be swiped. */
    phoneRow: on,
    /** Links under a link in the menu of phones: folded, unless all of them or the first ones are open. */
    phoneLinks: pick('open', 'first'),
    /** The line under the header as wide as the page instead of the screen. */
    lineWidth: pick('page'),
    /** Not on the home page; the shop's name is still read out there. */
    logoHome: pick('hide'),
    /** Account, search and cart where they are words. */
    toolSize: px(12, 18),
    /** The search icon; it stands on the left beside a logo in the middle, else on the right. */
    searchSide: pick('left', 'right'),
    countFill: color, countText: color,
    /** The picture in a wide panel of the menu. */
    shotShape: pick('square', 'tall', 'wide'), shotCorners: px(0, 40),
  },
  /** The announcement and the offer bar above the header. */
  news: {
    /** Not pixels: how long each text of the offer bar stays; 5 without it. */
    seconds: px(2, 10),
    size: px(12, 20), letterCase: pick(...CASES), spacing: pick(...SPACING),
    fill: color, text: color,
  },
  footer: {
    fill: color, text: color,
    /** Space above and below what the footer says, and the size of its words. */
    pad: px(16, 160), size: px(14, 20),
    /** The policies and the ways to pay, apart from the rest. */
    smallSize: px(12, 18),
    /** On phones the shop's own columns with a title are folded under it. */
    fold: on,
    /** The line above the footer, and those between folded columns. */
    border: px(0, 5), borderColor: color,
  },
  /** The buttons of the product page's options that show words; "chosen" is the one the buyer picked. */
  options: {
    fill: color, text: color, border: px(0, 6), borderColor: color, corners: px(0, 40),
    chosenFill: color, chosenText: color, chosenBorder: color,
    /** The buttons share the whole row instead of being as wide as their words. */
    stretch: on,
    /** A dropdown list instead of buttons. Colors that are circles stay circles. */
    look: pick('list'),
  },
  /** The product page's color circles (and squares and small photos). What is pressed around one stays 44px or more. */
  circles: { size: px(24, 64), corners: px(0, 32), border: px(0, 6), borderColor: color },
  /** The photos of the product page. Left open: one large photo that fills its frame, with small ones under it. On phones a product's photos are always swiped. */
  photos: {
    /** Small photos at the left or right side, none (with the photo's number or with dots), or all photos large: under each other or two in a row. Of wide screens, but for "none" and "dots". */
    show: pick('side', 'right', 'none', 'dots', 'column', 'grid'),
    fit: pick('whole'),
    /** Instead of small photos on phones: the photo's number, dots, or the edge of the next photo. */
    phone: pick('number', 'dots', 'next'),
    /** The small photos. */
    small: px(44, 72),
    /** On wide screens a photo is never higher than the screen. */
    low: on,
    /** Photos that belong to another color than the chosen one are left out. */
    own: on,
    /** On wide screens: the room between the photos and the details, and how much of the row the details take. */
    between: px(0, 96), details: pick('narrow', 'half', 'wide'),
    corners: px(0, 40), border: px(0, 6), borderColor: color,
    /** The arrows of the photos, of sliders and of the slideshow: thin corners in a circle without it. */
    arrow: pick('arrow', 'large', 'largeArrow'), arrowBox: pick('square', 'none'),
  },
  /** The bar with the price and the button that stays in view on the product page: on phones unless it is hidden, on computers when asked for. */
  buyBar: { phone: pick('hide'), wide: on },
  /** The products under the product (TogetherBlock). At most 4 are loaded, so there can be fewer but not more. The heading is one of our own phrases. */
  together: { /** Without one: four. */ count: pick('1', '2', '3', '6', '8'), columns: pick('2', '3', '4'), title: pick('like', 'with', 'more'), /** One row that is swiped. */ view: pick('slider') },
  /** The stars of reviews, and whether the number of reviews stands beside them. "single" is one star with the rating in numbers. */
  stars: { color, count: pick('hide'), look: pick('outline', 'single') },
  /** The link of a list of products in a section to all of them: its words, as one of the shop's buttons, and under the products instead of above them. */
  viewAll: { label: { kind: 'words', max: 30 }, look: pick('main', 'second'), place: pick('under') },
  /** Fields of the shop itself: search, sorting and filters, pincode and discount code. Never those of sign-in, account and checkout. */
  fields: {
    fill: color, text: color, border: px(0, 4), borderColor: color, corners: px(0, 40),
    /** The filters in use stand above the products as small links that take them away. */
    chips: on,
  },
  /** Pop-ups, the age check and the size guide; the full-screen photo takes the colors. */
  window: over,
  /** The side cart, the filters and the menus of the header. */
  panel: { ...over, /** The lines between what is in it. */ inner: color },
  /** The list under the search field: its box, and the names in it. */
  find: { corners: px(0, 40), letterCase: pick(...CASES) },
  /** Small buttons of the categories, search suggestions and the pop-up's discount code. */
  pill: { fill: color, text: color, borderColor: color, corners: px(0, 40) },
  cart: {
    nameCaps: on,
    /** The pictures of "You may also like"; the lines of a cart have none. */
    pictureCorners: px(0, 40), pictureBorder: px(0, 6), pictureLine: color,
    /** Where the button of an empty cart leads; the home page without it. */
    emptyLink: { kind: 'link' },
    /** The discount code box of the cart page; open without it. */
    coupon: pick('closed', 'hidden'),
    /** What the cart is called on its page and in the side cart. */
    title: { kind: 'words', max: 40 },
    /** The number of items beside that; the side cart alone has it when nothing is chosen. */
    itemCount: pick('show', 'hide'),
    /** Between the products, and a line there instead of a box around each. */
    lineGap: px(8, 36), divide: on,
    priceFont: pick(...FONTS),
    /** With a side cart: adding a product changes the number on the cart and opens nothing. */
    added: pick('count'),
  },
  /** The box with the total on the cart page. */
  summary: { fill: color, text: color, border: px(0, 6), borderColor: color, corners: px(0, 40) },
  icons: { weight: pick('thin', 'bold') },
  prices: {
    /** The currency's letters after the price, on cards, the product page and in the cart. */
    code: on,
    /** At the price of the product page: the discount in percent, that taxes are in it (only when they are), and stars that lead to the reviews. */
    percent: on, tax: on, stars: on,
    /** The same place in a shop whose prices do not include tax: that it is added at checkout. Apart from `tax`, which says nothing there. */
    taxLater: on,
    /** Pieces, not pixels: from how many left "Only N left" shows; 5 without it, and never with 0. */
    lowStock: px(0, 99),
    /** "Only a few left", without the number. */
    few: on,
    /** The old price before the new one, on cards and the product page. */
    oldFirst: on,
  },
  /** The picture in the browser's tab; the logo without it. */
  tab: { picture: image },
} as const satisfies Record<string, Record<string, DesignField>>;

export type DesignGroup = keyof typeof SHOP_DESIGN;
export const DESIGN_GROUPS = Object.keys(SHOP_DESIGN) as DesignGroup[];
/** The kinds of text whose size can be set, the largest first. */
export const TEXT_LEVELS = ['banner', 'title', 'section', 'small', 'body'] as const;
export type TextLevel = (typeof TEXT_LEVELS)[number];
/** Those that are headings: they can have a font and capitals of their own. */
export const HEADING_LEVELS = ['banner', 'title', 'section', 'small'] as const;

type ValueOf<F> = F extends { kind: 'color' | 'image' | 'link' | 'words' } ? string : F extends { kind: 'px' } ? number : F extends { kind: 'on' } ? true
  : F extends { kind: 'parts' } ? CardPart[] : F extends { options: readonly (infer O)[] } ? O : never;
export type DesignOf<G extends DesignGroup> = { -readonly [K in keyof (typeof SHOP_DESIGN)[G]]?: ValueOf<(typeof SHOP_DESIGN)[G][K]> };
export type ShopDesign = { [G in DesignGroup]?: DesignOf<G> };
export type CardDesign = DesignOf<'card'>;
export type BadgeDesign = DesignOf<'badge'>;
export type ButtonDesign = DesignOf<'main'>;
export type TextDesign = DesignOf<'text'>;
export type HeaderDesign = DesignOf<'header'>;
export type OverDesign = DesignOf<'window'>;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function imageValue(raw: unknown): string | undefined {
  try { return parseImageRef(raw, '') ?? undefined; } catch { return undefined; }
}
function wordsValue(raw: unknown, max: number): string | undefined {
  try { return plainText(raw, max, '') ?? undefined; } catch { return undefined; }
}
function linkValue(raw: unknown): string | undefined {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text.startsWith('/')) return safeHttpsUrl(text) ?? undefined;
  return SHOP_PATH.test(text.toLowerCase()) ? text.toLowerCase() : undefined;
}

/** One value as stored, or undefined when it is not one of the field's. */
function valueOf(field: DesignField, raw: unknown): unknown {
  switch (field.kind) {
    case 'color': return colorValue(raw) ?? undefined;
    case 'px': return typeof raw === 'number' && Number.isInteger(raw) && raw >= field.min && raw <= field.max ? raw : undefined;
    case 'pick': return typeof raw === 'string' && field.options.includes(raw) ? raw : undefined;
    case 'on': return raw === true ? true : undefined;
    case 'image': return imageValue(raw);
    case 'link': return linkValue(raw);
    case 'words': return wordsValue(raw, field.max);
    case 'parts': return Array.isArray(raw) && raw.length <= CARD_PARTS.length && raw.every((part, i) => (CARD_PARTS as readonly unknown[]).includes(part) && raw.indexOf(part) === i) && raw.includes('name')
      ? [...raw] : undefined;
  }
}

/** What is set, checked; undefined when nothing is. Unknown keys are dropped. `bad` is told the place of a value that is not allowed, which is left out. */
export function readDesign(raw: unknown, bad?: (path: string) => void): ShopDesign | undefined {
  if (!isObject(raw)) {
    if (raw !== undefined && raw !== null) bad?.('design');
    return undefined;
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const group of DESIGN_GROUPS) {
    const given = raw[group];
    if (!isObject(given)) {
      if (given !== undefined && given !== null) bad?.(`design.${group}`);
      continue;
    }
    const kept: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(SHOP_DESIGN[group] as Record<string, DesignField>)) {
      const value = given[key];
      if (value === undefined || value === null || value === '' || value === false) continue;
      const checked = valueOf(field, value);
      if (checked === undefined) bad?.(`design.${group}.${key}`);
      else kept[key] = checked;
    }
    if (Object.keys(kept).length) out[group] = kept;
  }
  return Object.keys(out).length ? out as ShopDesign : undefined;
}

/** The design with the colors that follow the palette as they are drawn now. */
export function drawnDesign(design: ShopDesign, palette: Palette): ShopDesign {
  return Object.fromEntries(Object.entries(design).map(([group, values]) => [group, Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key, (SHOP_DESIGN[group as DesignGroup] as Record<string, DesignField>)[key].kind === 'color' ? resolveColor(value as string, palette) : value]))]));
}

/** The design with some fields of one group changed; an undefined value goes back to the theme's own. */
export function withDesign<G extends DesignGroup>(design: ShopDesign | undefined, group: G, patch: DesignOf<G>): ShopDesign | undefined {
  return readDesign({ ...design, [group]: { ...design?.[group], ...patch } });
}

/** What is the shop's and not a look, so it stays when the shop takes another theme. */
export function keptDesign(design: ShopDesign | undefined): ShopDesign | undefined {
  const { card, header, news, cart, prices, tab, buyBar, together, stars, photos, viewAll, fields } = design ?? {};
  return readDesign({ card: { view: card?.view, swipe: card?.swipe, swipeWide: card?.swipeWide, buttonPhone: card?.buttonPhone }, header: { lightLogo: header?.lightLogo }, news: { seconds: news?.seconds },
    cart: { emptyLink: cart?.emptyLink, coupon: cart?.coupon, title: cart?.title, added: cart?.added }, prices, tab, buyBar, together, stars: { count: stars?.count }, photos: { own: photos?.own }, viewAll: { label: viewAll?.label }, fields: { chips: fields?.chips } });
}
