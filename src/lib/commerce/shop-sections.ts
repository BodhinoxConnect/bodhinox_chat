/**
 * Theme editor content for the public shop (store plan Phase 2): sections
 * with their blocks, the top menu, the footer, store pages and policy notes.
 *
 * Every section type is declared once in SECTION_SPECS as a fixed list of
 * fields (a short line, a paragraph, an image, a link, a choice, a number, a
 * category or a video link). The same spec validates what the editor sends
 * and draws the editor's form, and our own React components render the
 * result. Nothing here is customer code: texts are plain (React escapes them),
 * images are https URLs or media library ids, links are a fixed set of shop
 * paths or https URLs, and unknown keys are dropped. Client-safe.
 */
import { readSearchWords, type SearchWords } from './shop-insights-rules';
import { readShopLanguages, type ShopLocale } from './shop-languages';
import { resolveColor, type Palette } from './shop-color-value';
import { parseOwnCss, tidyCss } from './shop-css';
import {
  checkThemeSize, isShopTemplateId, mediaIdOf, parseColor, parseImageRef, parseThemeSettings, plainText, safeHttpsUrl, SHOP_SCHEMES, ShopThemeError,
  type ShopScheme, type ShopTemplateId, type ShopThemeSettings,
} from './shop-templates';
import { isSlug } from './catalogue/collection-rules';
import { SHOP_PATH, SLUG_PART as SLUG, UUID_PART as UUID } from './shop-paths';
import { menuMediaIds, openPicture, parseFooterExtras, parseMenuExtras, type FooterExtras, type MenuExtras } from './shop-menu';

// ---------------------------------------------------------------------------
// Fields

/** `extra`: added after shops were saved with the section, so it is only stored when it differs from the default, and a section without it stays as it was. */
export type ShopField = { extra?: true } & (
  | { key: string; kind: 'line'; max: number }
  /** `rich`: bold, italic, links and lists may be marked in it (shop-rich-text.ts); still stored as plain text. */
  | { key: string; kind: 'text'; max: number; rich?: true }
  | { key: string; kind: 'image' }
  | { key: string; kind: 'link' }
  /** `file`: a video file alone, not a link to YouTube. */
  | { key: string; kind: 'video'; file?: true }
  | { key: string; kind: 'category' }
  | { key: string; kind: 'collection' }
  | { key: string; kind: 'product' }
  /** One of the workspace's web forms, by its id; only a live one is drawn. */
  | { key: string; kind: 'form' }
  | { key: string; kind: 'choice'; options: readonly string[] }
  /** `auto`: the lowest value, which is the default, means "automatic". */
  | { key: string; kind: 'number'; min: number; max: number; default: number; auto?: true }
  /** A color (shop-color-value.ts), or null for the automatic one. `plain`: #rrggbb alone, neither see-through nor one of the palette. */
  | { key: string; kind: 'color'; plain?: true }
  /** The name links can lead to a section by: small letters, digits and dashes. */
  | { key: string; kind: 'anchor' }
  /** A moment in time, stored as an ISO string in UTC (the offer countdown's end). */
  | { key: string; kind: 'datetime' });

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export type FieldValue = string | number | null;
export type FieldValues = Record<string, FieldValue>;

const line = (key: string, max: number): ShopField => ({ key, kind: 'line', max });
const text = (key: string, max: number): ShopField => ({ key, kind: 'text', max });
const rich = (key: string, max: number): ShopField => ({ key, kind: 'text', max, rich: true });
const choice = (key: string, ...options: string[]): ShopField => ({ key, kind: 'choice', options });
const number = (key: string, min: number, max: number, start: number): ShopField => ({ key, kind: 'number', min, max, default: start });
const auto = (key: string, max: number): ShopField => ({ key, kind: 'number', min: 0, max, default: 0, auto: true });
const color = (key: string): ShopField => ({ key, kind: 'color' });
const image: ShopField = { key: 'image', kind: 'image' };
/** A picture with its description, for people who cannot see it and for search. */
const picture: ShopField[] = [image, line('alt', 120)];
const product = (key = 'product'): ShopField => ({ key, kind: 'product' });
/** How a product section lays its cards out. "auto" is the theme's own number of columns. */
const productLayout: ShopField[] = [
  { key: 'view', kind: 'choice', options: ['grid', 'slider', 'phoneSlider'] }, { key: 'columns', kind: 'choice', options: ['auto', '2', '3', '4', '5'] },
  { ...choice('onPhones', 'two', 'one'), extra: true },
];
const button: ShopField[] = [line('buttonLabel', 30), { key: 'buttonLink', kind: 'link' }];
const extra = (...fields: ShopField[]): ShopField[] => fields.map((field) => ({ ...field, extra: true }));
/** Another picture for phones, and the part of a picture that stays in view when it is cut to fit. */
const cut: ShopField[] = extra({ key: 'phoneImage', kind: 'image' }, choice('focus', 'center', 'top', 'bottom', 'left', 'right'));
/** The layer between a picture and the words on it: its color, and whether it is even or fades out. How strong it is says `overlay`. */
const layer: ShopField[] = extra(color('shadeColor'), choice('shadeLook', 'auto', 'even', 'below', 'above'));
/** The same where it is even without a choice. */
const evenLayer: ShopField[] = extra(color('shadeColor'), choice('shadeLook', 'even', 'below', 'above'));
/** The strength of a layer that had none to set. */
const strength: ShopField[] = extra(number('overlay', 0, 80, 40));
/** Whether a picture fills its place or is shown whole in it. */
const fit: ShopField[] = extra(choice('fit', 'cover', 'whole'));
/** What a video has besides its address. The last two are for a file alone: YouTube plays its own way. */
const player: ShopField[] = extra({ key: 'cover', kind: 'image' }, line('videoWords', 120), choice('videoFit', 'whole', 'cover'), choice('loops', 'no', 'yes'));
/** A video behind the words, over the picture that is its cover. */
const film: ShopField[] = extra({ key: 'backVideo', kind: 'video', file: true }, choice('videoPhone', 'no', 'yes'));
/** Cards side by side: how many on a computer, and in a row to swipe instead. */
const perRow = choice('perRow', 'auto', '1', '2', '3', '4', '5', '6');
const cards: ShopField[] = extra(choice('view', 'grid', 'slider', 'phoneSlider'), perRow, choice('arrowsAt', 'sides', 'above'));
/** The room between cards: beside each other, and between their rows. */
const cardGaps: ShopField[] = extra(choice('cardGap', 'usual', 'none', 'small', 'large'), choice('rowGap', 'usual', 'none', 'small', 'large'));

export const SHOP_SECTION_TYPES = [
  'announcement', 'banner', 'slideshow', 'categories', 'featured_collection', 'product_grid', 'image_text', 'testimonials',
  'faq', 'video', 'text', 'whatsapp',
  'offer', 'trust_badges', 'logo_strip', 'gallery', 'signup', 'best_sellers', 'recently_viewed',
  'columns', 'collage', 'collection_list', 'featured_product', 'stats', 'marquee', 'before_after', 'lookbook', 'steps', 'contact', 'quote', 'divider', 'blocks', 'shop_reviews',
  'form', 'blog_posts', 'quick_order', 'content_tabs', 'branches',
] as const;
export type ShopSectionType = (typeof SHOP_SECTION_TYPES)[number];
export const isSectionType = (value: unknown): value is ShopSectionType =>
  typeof value === 'string' && (SHOP_SECTION_TYPES as readonly string[]).includes(value);

export interface SectionSpec {
  fields: ShopField[];
  /**
   * Repeated blocks inside the section (slides, testimonials, questions). With `kinds`, each block is one of several pieces: its
   * `kind` names it, `col` is its column, and the rest of its fields are the kind's own. Read them with fieldsOf().
   */
  items?: { fields: ShopField[]; kinds?: Record<string, ShopField[]>; min: number; max: number };
}

/** The fixed icons a trust badge may show (drawn by our own icon set, never an uploaded file). */
export const TRUST_ICONS = ['truck', 'shield', 'returns', 'cash', 'leaf', 'star', 'support', 'badge'] as const;
export type TrustIcon = (typeof TRUST_ICONS)[number];

/** The pieces a blank section is built from. */
export const BLOCK_KINDS = [
  'heading', 'text', 'image', 'button', 'product', 'video', 'icon', 'chat', 'line', 'list', 'fold', 'quote', 'label', 'countdown', 'products', 'social',
  // Holds other blocks (see "Groups of blocks").
  'group',
  // About the shop itself (shop-blocks-shop.tsx).
  'pay', 'copyright', 'details', 'hours', 'search',
  // Titles that each open their own words (shop-tabs.tsx).
  'tabs',
  // The reviews buyers wrote (shop-reviews.tsx).
  'reviews',
  // A link or button that opens a window with the owner's words (shop-blocks-popup.tsx).
  'popup',
  // One of the workspace's web forms (shop-sections-form.tsx).
  'form',
] as const;
/** The most tabs of a `tabs` block: `tab1` is the title of the first, `tabText1` its words. */
export const TAB_COUNT = 6;
export type BlockKind = (typeof BLOCK_KINDS)[number];
/** The columns of a blank section, as shares of its width. */
export const BLOCK_SPLITS = {
  one: [1], two: [1, 1], two_left: [2, 1], two_right: [1, 2], three: [1, 1, 1], four: [1, 1, 1, 1],
  bit_left: [3, 2], bit_right: [2, 3], most_left: [3, 1], most_right: [1, 3], middle: [1, 2, 1], five: [1, 1, 1, 1, 1], six: [1, 1, 1, 1, 1, 1],
} as const satisfies Record<string, readonly number[]>;
export type BlockSplit = keyof typeof BLOCK_SPLITS;

/** The order of the products a section picks. `newest` is told by the date they were added. */
export const PRODUCT_SORTS = ['featured', 'price_asc', 'price_desc', 'name', 'newest'] as const;

/**
 * Which of the reviews buyers wrote are shown, and how. "best": five and then four stars, with words. Keys of their own, as `limit`, `sort`
 * and `view` have words about products.
 */
const reviews: ShopField[] = [
  choice('reviewOrder', 'newest', 'best'), { key: 'collection', kind: 'collection' }, { key: 'category', kind: 'category' }, choice('reviewLook', 'cards', 'slider', 'large'), number('reviewCount', 2, 12, 6),
  ...extra(choice('reviewAverage', 'yes', 'no'), choice('reviewProduct', 'yes', 'no')),
];
/** What has to be read for a section or block of reviews: those with the same key show the same ones. A collection wins over a category. */
export const reviewsKey = ({ reviewOrder, collection, category }: FieldValues): string =>
  `${reviewOrder === 'best' ? 'best' : 'newest'} ${collection ? `collection ${collection}` : category ? `category ${category}` : 'all'}`;
/** The values of every section and block of reviews. */
export const reviewParts = (sections: readonly Pick<ShopSection, 'type' | 'settings' | 'items'>[]): FieldValues[] =>
  sections.flatMap((s) => (s.type === 'shop_reviews' ? [s.settings] : s.type === 'blocks' ? s.items.filter((item) => item.kind === 'reviews') : []));

/** The sign at the end of a question, and the icon before it. */
const foldSign = choice('foldSign', 'plus', 'arrow'), foldIcon = choice('foldIcon', 'none', ...TRUST_ICONS);
/** Where a block sits and where it shows; every kind has these. */
const placed: ShopField[] = [choice('align', 'left', 'center', 'right'), choice('phoneAlign', 'same', 'left', 'center', 'right'), choice('show', 'all', 'phone', 'desktop')];
const shown: ShopField[] = [choice('show', 'all', 'phone', 'desktop')];
/** The edge of a section or a block. Corners "theme" are the shop's own. */
const edge: ShopField[] = [number('border', 0, 12, 0), color('borderColor'), choice('corners', 'theme', 'none', 'small', 'medium', 'large', 'round'), choice('shadow', 'none', 'soft', 'medium', 'strong')];
/** How letters look. A size in pixels wins over the named size; without one for phones a large size is made smaller there. */
const letters: ShopField[] = [
  auto('px', 160), auto('phonePx', 120), choice('font', 'auto', 'heading', 'body'), choice('weight', 'auto', 'light', 'normal', 'medium', 'bold', 'black'),
  choice('spacing', 'normal', 'tight', 'wide', 'wider'), choice('leading', 'auto', 'tight', 'normal', 'loose'), choice('letterCase', 'auto', 'upper', 'normal'),
];
/** Room inside a block at one of its sides, on top of `pad`, which is all around. */
export const MORE_ROOM = ['moreTop', 'moreRight', 'moreBottom', 'moreLeft'] as const;
/**
 * The design every kind of block can have, on the thing itself (a button's own fill, a picture's own border). Pixels, unless the key is
 * `width` (percent of the column).
 */
const design: ShopField[] = [
  number('above', 0, 200, 0), number('pad', 0, 80, 0), ...MORE_ROOM.map((key) => number(key, 0, 120, 0)), color('textColor'), color('fill'), ...edge,
  choice('hover', 'none', 'lift', 'grow', 'fade'), choice('enter', 'none', 'fade', 'up', 'zoom', 'left', 'right'),
  number('phoneAbove', -1, 200, -1), number('phonePad', -1, 80, -1), choice('phoneCorners', 'same', 'theme', 'none', 'small', 'medium', 'large', 'round'),
];
/**
 * Values of its own on phones. Not set (`same`, 0 for a width, -1 for room, where 0 is a size), a phone follows the computer's value as it always did.
 */
const wide: ShopField[] = [number('width', 10, 100, 100), auto('phoneWidth', 100)];
const textSize: ShopField[] = [choice('textSize', 'normal', 'small', 'large'), choice('phoneTextSize', 'same', 'normal', 'small', 'large')];
/** How a block looks, as the builder groups it. Every other field is what the block says or shows. */
export const BLOCK_DESIGN_GROUPS = {
  place: ['align', 'phoneAlign', 'width', 'phoneWidth', 'above', 'phoneAbove', 'pad', 'phonePad', ...MORE_ROOM, 'show'],
  letters: ['size', 'phoneSize', 'textSize', 'phoneTextSize', 'px', 'phonePx', 'font', 'weight', 'spacing', 'leading', 'letterCase', 'breaks'],
  paint: ['textColor', 'fill', 'border', 'borderColor', 'corners', 'phoneCorners', 'shadow'],
  effects: ['hover', 'enter'],
} as const;
export type BlockDesignGroup = keyof typeof BLOCK_DESIGN_GROUPS;
const BLOCK_FIELDS: Record<BlockKind, ShopField[]> = {
  heading: [line('text', 120), choice('size', 'large', 'small', 'medium', 'huge'), choice('phoneSize', 'same', 'small', 'medium', 'large', 'huge'), ...placed, ...letters, choice('breaks', 'auto', 'balance'), ...wide, ...design],
  text: [rich('text', 1500), ...textSize, ...placed, ...letters, ...wide, ...design],
  image: [...picture, { key: 'link', kind: 'link' }, choice('shape', 'auto', 'square', 'portrait', 'wide', 'round'), ...wide, ...placed, line('caption', 200), number('focusX', 0, 100, 50), number('focusY', 0, 100, 50), ...fit, ...design],
  button: [...button, choice('tone', 'filled', 'accent', 'outline', 'plain'), ...placed, choice('buttonSize', 'normal', 'small', 'large'), choice('buttonWide', 'auto', 'half', 'full'), ...extra(choice('buttonPhone', 'same', 'auto', 'full')), choice('buttonIcon', 'none', 'arrow', 'bag', 'star'), ...design],
  product: [product(), ...shown, ...design],
  video: [{ key: 'video', kind: 'video' }, line('caption', 200), ...player, ...shown, ...wide, ...design],
  icon: [{ key: 'icon', kind: 'choice', options: TRUST_ICONS }, line('text', 80), ...extra(...picture), ...placed, auto('iconPx', 120), ...design],
  chat: [line('buttonLabel', 30), line('message', 200), ...placed, ...design],
  line: [choice('look', 'line', 'space'), ...shown, auto('tall', 400), ...extra(auto('phoneTall', 400)), number('thick', 1, 12, 1), ...extra(choice('ends', 'square', 'round')), ...wide, color('textColor')],
  /** One point on each line of `points`. */
  list: [text('points', 800), choice('mark', 'check', 'dot', 'arrow', 'star', 'number'), ...textSize, ...placed, ...letters, ...wide, ...design],
  /** A question that opens its answer. */
  fold: [line('question', 160), rich('answer', 1000), choice('folded', 'closed', 'open'), ...extra(foldSign, foldIcon), ...shown, ...design],
  quote: [text('quote', 400), line('name', 60), number('stars', 0, 5, 0), ...placed, ...letters, ...wide, ...design],
  label: [line('text', 40), choice('tone', 'filled', 'accent', 'outline', 'plain'), ...placed, ...design],
  /** Counts down to a moment; after it the block is gone from the shop. */
  countdown: [{ key: 'endsAt', kind: 'datetime' }, ...placed, ...design],
  products: [{ key: 'collection', kind: 'collection' }, { key: 'category', kind: 'category' }, number('limit', 1, 12, 4), choice('sort', ...PRODUCT_SORTS), ...productLayout, ...shown, ...design],
  /** The shop's own social profiles, from its footer settings. */
  social: [choice('socialLook', 'icons', 'names'), ...placed, ...design],
  /**
   * Other blocks, under each other or side by side. `along` is their place in the direction they follow each other in, `across` the other one:
   * under each other, the side for those without an `align` of their own. Side by side, a block's `width` is its share of the row. `link` only
   * counts while nothing in the group is a link or a button itself.
   */
  group: [
    choice('flow', 'down', 'beside'), choice('flowPhone', 'down', 'beside'), number('between', 0, 120, 16), choice('along', 'start', 'middle', 'end', 'spread'), choice('across', 'start', 'middle', 'end', 'spread'),
    choice('wrap', 'yes', 'no'), auto('minTall', 900), image, number('overlay', 0, 80, 40), ...evenLayer, ...fit, ...cut.slice(1), { key: 'link', kind: 'link' }, ...placed, ...wide, ...design,
  ],
  /** One way to pay on each line of `points`, in the owner's words. */
  pay: [text('points', 300), ...placed, ...design],
  /** The year and the shop's name, and what the owner adds after them. */
  copyright: [line('text', 120), ...textSize, ...placed, ...letters, ...wide, ...design],
  /** The contact details of the footer: all of them, or one. */
  details: [choice('detail', 'all', 'phone', 'email', 'address'), ...textSize, ...placed, ...letters, ...wide, ...design],
  /** The opening hours of the footer, under words of the owner's. */
  hours: [line('text', 60), ...textSize, ...placed, ...letters, ...wide, ...design],
  /** The shop's search. `text`: what stands in the empty field. */
  search: [line('text', 60), ...shown, ...wide, ...design],
  tabs: [...Array.from({ length: TAB_COUNT }, (_, i) => [line(`tab${i + 1}`, 40), rich(`tabText${i + 1}`, 1000)]).flat(), ...shown, ...wide, ...design],
  reviews: [...reviews, ...shown, ...design],
  /** `heading`, `text` and the picture are in the window. */
  popup: [line('buttonLabel', 30), line('heading', 80), rich('text', 2000), ...picture, choice('tone', 'plain', 'filled', 'accent', 'outline'), ...extra(choice('opens', 'window', 'side')), ...placed, ...design],
  form: [{ key: 'form', kind: 'form' }, ...shown, ...design],
};
/**
 * What any block of a blank section can have besides the fields of its kind (so fieldsOf() does not name them): hidden for everyone, and
 * what the owner calls it, which buyers never see. Like `groupId` and `inGroup` they are only stored when they say something.
 */
export const BLOCK_EXTRAS = { hide: choice('hide', 'no', 'yes'), ownName: line('ownName', 40) } as const;
/** A block that is on the left in a group that puts its blocks elsewhere. `align` cannot say so: its "left" is never stored, and means "not chosen". */
const LEFT = choice('left', 'no', 'yes');

export const SECTION_SPECS: Record<ShopSectionType, SectionSpec> = {
  announcement: { fields: [line('text', 120), { key: 'link', kind: 'link' }] },
  banner: {
    fields: [{ key: 'style', kind: 'choice', options: ['auto', 'split', 'full', 'band'] }, ...picture, line('heading', 80), line('text', 200), ...button,
      line('button2Label', 30), { key: 'button2Link', kind: 'link' },
      { key: 'height', kind: 'choice', options: ['medium', 'small', 'large', 'screen'] }, { key: 'align', kind: 'choice', options: ['left', 'center'] },
      { key: 'overlay', kind: 'number', min: 0, max: 80, default: 40 }, ...cut, ...extra(choice('textPlace', 'auto', 'top', 'middle', 'bottom')), ...layer, ...film,
      // What is pressed: its buttons, all of it, or a picture that stands alone, as a finished poster does.
      ...extra(choice('press', 'button', 'all', 'picture'))],
  },
  slideshow: {
    fields: [...extra(choice('play', 'off', 'on'), number('seconds', 3, 10, 5), choice('height', 'medium', 'small', 'large', 'screen'), choice('align', 'left', 'center', 'right'), choice('textPlace', 'auto', 'top', 'middle', 'bottom'), choice('arrows', 'no', 'yes'), choice('slideMark', 'none', 'dots', 'count'), choice('wordsAt', 'on', 'below'), choice('gap', 'normal', 'none', 'small', 'large'), choice('press', 'button', 'all')), ...strength, ...layer],
    // A slide can have a video behind its words, and a layer of its own strength (0: the section's).
    items: { fields: [...picture, line('heading', 80), line('text', 200), ...button, ...cut, ...film, ...extra(auto('slideShade', 80))], min: 1, max: 6 },
  },
  /** Without pictures of its own it shows the shop's categories the way the theme says. */
  categories: {
    fields: [line('title', 60), ...extra(choice('categoryLook', 'theme', 'chips', 'tiles', 'round'), perRow), ...cardGaps, ...strength, ...layer],
    items: { fields: [{ key: 'category', kind: 'category' }, image], min: 0, max: 12 },
  },
  featured_collection: {
    // A collection, when set, wins over the category (older saved themes only have the category).
    fields: [line('title', 60), { key: 'collection', kind: 'collection' }, { key: 'category', kind: 'category' },
      { key: 'limit', kind: 'number', min: 2, max: 12, default: 4 }, ...productLayout, ...extra(choice('sort', ...PRODUCT_SORTS))],
  },
  product_grid: {
    fields: [line('title', 60), { key: 'sort', kind: 'choice', options: PRODUCT_SORTS },
      { key: 'limit', kind: 'number', min: 2, max: 24, default: 8 }, ...productLayout,
      // A card with a picture, words and a link among the products, at the chosen place. Drawn once it has a picture.
      ...extra({ key: 'promoImage', kind: 'image' }, line('promoHeading', 60), line('promoText', 120), { key: 'promoLink', kind: 'link' }, number('promoAt', 1, 24, 3))],
  },
  image_text: {
    fields: [...picture, line('heading', 80), rich('text', 1000), ...button, { key: 'imageSide', kind: 'choice', options: ['left', 'right'] }, ...extra(choice('imageShare', 'half', 'small', 'large'), choice('shape', 'usual', 'auto', 'square', 'portrait', 'wide', 'round'), choice('pictureTall', 'auto', 'small', 'medium', 'large', 'screen'), choice('toEdge', 'no', 'yes')), ...cut.slice(1)],
  },
  testimonials: { fields: [line('title', 60), ...cards, ...cardGaps], items: { fields: [text('quote', 400), line('name', 60), { key: 'stars', kind: 'number', min: 0, max: 5, default: 0 }, ...extra(image)], min: 1, max: 8 } },
  faq: { fields: [line('title', 60), ...extra(foldSign, choice('firstOpen', 'no', 'yes'))], items: { fields: [line('question', 160), rich('answer', 1000), ...extra(foldIcon)], min: 1, max: 20 } },
  video: { fields: [line('title', 60), { key: 'video', kind: 'video' }, line('caption', 200), ...player] },
  text: { fields: [line('heading', 80), rich('text', 2000), { key: 'align', kind: 'choice', options: ['left', 'center'] }] },
  whatsapp: { fields: [line('heading', 80), line('text', 200), line('buttonLabel', 30), line('message', 200)] },
  /** An offer with a countdown; it hides itself once `endsAt` has passed. */
  offer: { fields: [line('heading', 80), line('text', 200), { key: 'endsAt', kind: 'datetime' }, ...button] },
  trust_badges: { fields: [line('title', 60)], items: { fields: [{ key: 'icon', kind: 'choice', options: TRUST_ICONS }, line('text', 60), ...extra(image)], min: 1, max: 4 } },
  logo_strip: { fields: [line('title', 60), ...extra(choice('view', 'grid', 'slider'))], items: { fields: [image, line('name', 60)], min: 1, max: 8 } },
  gallery: { fields: [line('title', 60), ...cards, ...extra(choice('shape', 'square', 'auto', 'portrait', 'wide', 'round'), choice('gap', 'normal', 'none', 'small', 'large'), choice('arrange', 'even', 'bento'))], items: { fields: [...picture, { key: 'link', kind: 'link' }], min: 1, max: 12 } },
  /** Sign-up: opens the shop's WhatsApp chat with "Subscribe" typed in (there is no anonymous subscriber list to write to). */
  signup: { fields: [line('heading', 80), line('text', 200), line('buttonLabel', 30)] },
  /** Ranked by real sales (paid or confirmed cash on delivery) in the last `days` days. */
  best_sellers: { fields: [line('title', 60), { key: 'days', kind: 'number', min: 7, max: 365, default: 30 }, { key: 'limit', kind: 'number', min: 2, max: 12, default: 4 }, ...productLayout] },
  /** The visitor's own recently opened products, from their browser only. */
  recently_viewed: { fields: [line('title', 60), { key: 'limit', kind: 'number', min: 2, max: 12, default: 4 }] },
  /** Two to four cards side by side: a picture, a heading, a text and a link. */
  columns: {
    fields: [line('title', 60), { key: 'align', kind: 'choice', options: ['left', 'center'] }, ...cards, ...cardGaps, ...extra(choice('shape', 'usual', 'auto', 'square', 'portrait', 'wide', 'round'))],
    items: { fields: [...picture, line('heading', 80), rich('text', 300), ...button], min: 1, max: 8 },
  },
  /** One large picture beside two small ones, each with its own link. */
  collage: { fields: [line('title', 60), { key: 'imageSide', kind: 'choice', options: ['left', 'right'] }, ...strength, ...layer], items: { fields: [image, line('heading', 80), { key: 'link', kind: 'link' }], min: 1, max: 3 } },
  /** Collections as picture tiles; a tile without a picture shows its first product. */
  collection_list: {
    fields: [line('title', 60), ...cards, ...cardGaps, ...extra(choice('shape', 'usual', 'auto', 'square', 'portrait', 'wide', 'round'), choice('nameAt', 'below', 'on'), choice('arrange', 'even', 'bento')), ...strength, ...layer],
    items: { fields: [{ key: 'collection', kind: 'collection' }, image, line('heading', 80)], min: 1, max: 16 },
  },
  featured_product: { fields: [product(), line('heading', 80), rich('text', 600), { key: 'imageSide', kind: 'choice', options: ['left', 'right'] }, ...extra(choice('photos', 'one', 'all'), choice('buyHere', 'no', 'yes'))] },
  /** The shop's own numbers ("12 years", "400 weavers"), typed by the shop. */
  stats: { fields: [line('title', 60)], items: { fields: [line('value', 16), line('text', 60)], min: 1, max: 4 } },
  /** One line of text running across the page. */
  marquee: { fields: [{ key: 'speed', kind: 'choice', options: ['normal', 'slow', 'fast'] }, ...extra(choice('way', 'left', 'right'), choice('gap', 'normal', 'none', 'small', 'large'), choice('lettering', 'filled', 'outline'))], items: { fields: [line('text', 60), ...extra({ key: 'link', kind: 'link' }, image)], min: 1, max: 6 } },
  before_after: { fields: [line('title', 60), { key: 'before', kind: 'image' }, { key: 'after', kind: 'image' }, line('caption', 200),
    ...extra(choice('labelsAt', 'bottom', 'top', 'none'), line('beforeWords', 30), line('afterWords', 30), choice('slideWay', 'sideways', 'updown'), color('barColor'), choice('shape', 'usual', 'square', 'portrait', 'wide'))] },
  /** A picture with products marked on it (position in percent from the left and the top). */
  lookbook: {
    fields: [line('title', 60), image, ...extra(color('dotColor'), color('dotInk'), choice('pinNames', 'no', 'yes'))],
    items: { fields: [product(), { key: 'x', kind: 'number', min: 2, max: 98, default: 50 }, { key: 'y', kind: 'number', min: 2, max: 98, default: 50 }], min: 1, max: 5 },
  },
  steps: { fields: [line('title', 60)], items: { fields: [line('heading', 80), rich('text', 300)], min: 1, max: 5 } },
  /** The contact details from the footer, with a map link for the address. */
  contact: { fields: [line('title', 60), line('text', 200)] },
  quote: { fields: [text('quote', 400), line('name', 60)] },
  divider: { fields: [{ key: 'look', kind: 'choice', options: ['line', 'space'] }] },
  /** The published reviews of the shop's products (review-data.ts): never typed here, so never made up. */
  shop_reviews: { fields: [line('title', 60), ...reviews] },
  /** An empty section: one to four columns the owner fills with blocks, over its colors or a picture. */
  blocks: {
    fields: [choice('split', ...Object.keys(BLOCK_SPLITS)), choice('gap', 'normal', 'none', 'small', 'large'), choice('valign', 'top', 'middle', 'bottom', 'baseline'),
      choice('box', 'none', 'card', 'outline'), choice('phone', 'stack', 'reverse', 'side'), choice('height', 'auto', 'small', 'medium', 'large', 'screen'), image,
      { key: 'overlay', kind: 'number', min: 0, max: 80, default: 40 }, ...evenLayer, ...fit, ...cut.slice(1), ...film],
    items: { fields: [choice('kind', ...BLOCK_KINDS), number('col', 1, 6, 1)], kinds: BLOCK_FIELDS, min: 0, max: 60 },
  },
  /** A web form of the workspace, filled in right on the page (shop-sections-form.tsx). */
  form: { fields: [line('title', 60), line('text', 200), { key: 'form', kind: 'form' }] },
  /** The shop's newest published articles, all of them or those with one tag. */
  blog_posts: { fields: [line('title', 60), line('tag', 40), number('postCount', 2, 12, 3)] },
  /** Products in rows, each with its option and quantity, and one button that adds them all to the cart. */
  quick_order: {
    fields: [line('title', 60), { key: 'collection', kind: 'collection' }, { key: 'category', kind: 'category' }, number('limit', 2, 12, 6), choice('sort', ...PRODUCT_SORTS)],
  },
  content_tabs: { fields: [line('title', 60)], items: { fields: [line('label', 30), ...picture, line('heading', 80), rich('text', 1000), ...button], min: 1, max: 6 } },
  /** The shop's branches, typed by the owner; directions are a link, no map is loaded. */
  branches: { fields: [line('title', 60)], items: { fields: [line('name', 60), text('branchAddress', 300), line('branchPhone', 24), line('branchHours', 120)], min: 1, max: 12 } },
};

/** The fields one block has: the section's own, and those of the block's kind. */
export function fieldsOf(items: SectionSpec['items'], item: unknown): ShopField[] {
  if (!items) return [];
  const kind = isObject(item) ? item.kind : undefined;
  return items.kinds ? [...items.fields, ...(typeof kind === 'string' && Object.hasOwn(items.kinds, kind) ? items.kinds[kind] : [])] : items.fields;
}
/** The fields of a section, or of one of its blocks. */
export const partFields = (section: ShopSection, item?: number): ShopField[] =>
  (item === undefined ? SECTION_SPECS[section.type].fields : fieldsOf(SECTION_SPECS[section.type].items, section.items[item]));

// ---------------------------------------------------------------------------
// Groups of blocks

/*
 * The blocks of a blank section are one flat list, whatever they are in. A block of the kind "group" has a `groupId`, and a block in it
 * names that in `inGroup`; their order in the list is their order in the group, and they stand in their group's column whatever their own
 * `col` says. Groups go two deep. Everything that walks, copies or removes blocks does it with these, by index in that list:
 *   childrenOf(items, id)    the blocks right in a group; with null those that are in none, the only ones that have a column
 *   blocksUnder(items, i)    everything in a group, at any depth, in the list's order (nothing for another kind)
 *   groupsOver(items, i)     the groups around a block, the nearest first
 *   isHidden(items, i)       hidden itself, or in a group that is
 *   shownBlocks(items)       the list without what is hidden
 *   blockOrder(section)      the places in the list, in the order the blocks are drawn
 *   withNewIds(blocks, beside)  blocks with ids that those `beside` do not use; what they say about each other stays true
 *   blockCopy(items, i)      a block with everything in it, ready to be put in the same section
 *   withoutBlock(items, i)   the list without a block and everything in it
 */
export const GROUP_LEVELS = 2;
const GROUP_ID = /^g[a-z0-9]{1,8}$/;

export const childrenOf = (items: readonly FieldValues[], id: string | null): number[] => items.flatMap((item, i) => ((item.inGroup ?? null) === id ? [i] : []));

export function groupsOver(items: readonly FieldValues[], index: number): number[] {
  const over: number[] = [];
  for (let id = items[index]?.inGroup; id;) {
    const at = items.findIndex((item) => item.kind === 'group' && item.groupId === id);
    if (at < 0 || over.includes(at)) break;
    over.push(at);
    id = items[at].inGroup;
  }
  return over;
}

export const blocksUnder = (items: readonly FieldValues[], index: number): number[] =>
  (items[index]?.kind === 'group' ? items.flatMap((_, i) => (i !== index && groupsOver(items, i).includes(index) ? [i] : [])) : []);

export const isHidden = (items: readonly FieldValues[], index: number): boolean => [index, ...groupsOver(items, index)].some((i) => items[i].hide === 'yes');

/** The blocks buyers can see, without those in a hidden group. The groups of every one that is left are left too. */
export const shownBlocks = (items: readonly FieldValues[]): FieldValues[] => items.filter((_, i) => !isHidden(items, i));

/**
 * The blocks of a section in the order they are drawn: column by column, and what is in a group where the group is. Without groups that is
 * the order they are stored in, as it always was.
 */
export function blockOrder({ type, settings, items }: Pick<ShopSection, 'type' | 'settings' | 'items'>): number[] {
  if (type !== 'blocks' || !items.some((item) => item.kind === 'group')) return items.map((_, i) => i);
  const last = BLOCK_SPLITS[(settings.split as BlockSplit | null | undefined) ?? 'one'].length;
  const column = (i: number) => Math.min((items[i].col as number | null | undefined) ?? 1, last);
  const within = (i: number): number[] => [i, ...(items[i].kind === 'group' ? childrenOf(items, items[i].groupId as string).flatMap(within) : [])];
  return childrenOf(items, null).sort((a, b) => column(a) - column(b) || a - b).flatMap(within);
}

export function withNewIds(blocks: readonly FieldValues[], beside: readonly FieldValues[]): FieldValues[] {
  const taken = new Set([...beside, ...blocks].map((item) => item.groupId));
  const ids = new Map<FieldValue, string>();
  let n = 1;
  for (const { groupId } of blocks) if (groupId) {
    while (taken.has(`g${n}`)) n++;
    ids.set(groupId, `g${n}`);
    taken.add(`g${n}`);
  }
  return blocks.map((item) => ({ ...item, ...(item.groupId && { groupId: ids.get(item.groupId)! }), ...(item.inGroup && { inGroup: ids.get(item.inGroup) ?? item.inGroup }) }));
}

export const blockCopy = (items: readonly FieldValues[], index: number): FieldValues[] => withNewIds([index, ...blocksUnder(items, index)].map((i) => items[i]), items);

export function withoutBlock(items: readonly FieldValues[], index: number): FieldValues[] {
  const gone = new Set([index, ...blocksUnder(items, index)]);
  return items.filter((_, i) => !gone.has(i));
}

/** What a block has besides its kind's fields, checked one by one; parseGroups() checks them together. */
function parseExtras(raw: unknown, kind: FieldValue, path: string): FieldValues {
  if (!isObject(raw)) return {};
  const id = (key: 'groupId' | 'inGroup'): string | null => {
    const value = raw[key];
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !GROUP_ID.test(value)) throw new ShopThemeError(`${path}.${key}`);
    return value;
  };
  const groupId = kind === 'group' ? id('groupId') : null, inGroup = id('inGroup');
  if (kind === 'group' && !groupId) throw new ShopThemeError(`${path}.groupId`);
  const hide = parseField(BLOCK_EXTRAS.hide, raw.hide, path), ownName = parseField(BLOCK_EXTRAS.ownName, raw.ownName, path);
  const left = inGroup && parseField(LEFT, raw.left, path) === 'yes';
  return { ...(groupId && { groupId }), ...(inGroup && { inGroup }), ...(left && { left: 'yes' }), ...(hide === 'yes' && { hide }), ...(ownName && { ownName }) };
}

/** Refuses two groups with one id, a block in a group that is not there, and groups in each other or too deep. */
function parseGroups(items: FieldValues[], path: string): FieldValues[] {
  const groups = new Map<FieldValue, FieldValues>();
  items.forEach((item, i) => {
    if (!item.groupId) return;
    if (groups.has(item.groupId)) throw new ShopThemeError(`${path}.items.${i}.groupId`);
    groups.set(item.groupId, item);
  });
  items.forEach((item, i) => {
    // A circle never ends, so it is too deep as well.
    let depth = item.groupId ? 1 : 0;
    for (let id = item.inGroup; id; id = groups.get(id)!.inGroup) if (!groups.has(id) || ++depth > GROUP_LEVELS) throw new ShopThemeError(`${path}.items.${i}.inGroup`);
  });
  return items;
}

/** The section picker's groups. Every type is in exactly one. */
export const SECTION_GROUPS = {
  layout: ['blocks', 'divider'],
  top: ['banner', 'slideshow', 'announcement', 'marquee', 'offer'],
  products: ['product_grid', 'featured_collection', 'best_sellers', 'featured_product', 'quick_order', 'categories', 'collection_list', 'lookbook', 'recently_viewed'],
  story: ['image_text', 'text', 'content_tabs', 'columns', 'steps', 'collage', 'gallery', 'before_after', 'video', 'quote', 'blog_posts'],
  trust: ['shop_reviews', 'testimonials', 'trust_badges', 'stats', 'logo_strip', 'faq'],
  connect: ['form', 'whatsapp', 'signup', 'contact', 'branches'],
} as const satisfies Record<string, readonly ShopSectionType[]>;
export type SectionGroup = keyof typeof SECTION_GROUPS;

/** How a section looks, whatever its type. The first option of each is the default and is not stored. */
export const SECTION_STYLE_OPTIONS = {
  scheme: SHOP_SCHEMES,
  space: ['normal', 'none', 'small', 'large'],
  width: ['page', 'full', 'narrow'],
  show: ['all', 'phone', 'desktop'],
  /** Space on phones, when it differs from wide screens. */
  phoneSpace: ['same', 'none', 'small', 'normal', 'large'],
  /** How it comes into view while scrolling; "theme" follows the shop's own setting. Never with reduced motion. */
  motion: ['theme', 'none', 'fade', 'up', 'zoom', 'left', 'right'],
  /** The width of what is inside, in the middle of the section. */
  inner: ['normal', 'medium', 'narrow'],
  /** The size of the section's headings, when it differs from the shop's. */
  headings: ['theme', 'small', 'large', 'huge'],
  minHeight: ['auto', 'small', 'medium', 'large', 'screen'],
  /** What is behind the section: its color scheme, one color, two colors that run into each other, or a picture. */
  back: ['scheme', 'color', 'blend', 'picture'],
  corners: ['theme', 'none', 'small', 'medium', 'large', 'round'],
  shadow: ['none', 'soft', 'medium', 'strong'],
  /** The picture behind it: still, or slowly coming closer. */
  backMove: ['none', 'zoom'],
  /** Whether it fills the section, the part of it that stays in view, and how the layer over it lies. */
  backFit: ['cover', 'whole'],
  backFocus: ['center', 'top', 'bottom', 'left', 'right'],
  shadeLook: ['even', 'below', 'above'],
  /** Headings on several lines: the lines about equally long. */
  breaks: ['auto', 'balance'],
  /** Where the title over the section stands. */
  titles: ['left', 'center'],
  /** The shape of its upper and lower edge (shop-section-edges.ts). A slant rises to the right, or with "back" to the left. */
  edgeTop: ['straight', 'wave', 'curve', 'slant', 'slant_back'],
  edgeBottom: ['straight', 'wave', 'curve', 'slant', 'slant_back'],
} as const;
/** The rest of a section's look, stored with its style: only what differs from the default. Pixels, degrees and percent. */
export const SECTION_DESIGN_FIELDS: readonly ShopField[] = [
  number('top', 0, 240, 0), number('bottom', 0, 240, 0), number('roomLeft', 0, 240, 0), number('roomRight', 0, 240, 0), color('backColor'), color('backColor2'), number('angle', 0, 360, 180), { key: 'backImage', kind: 'image' },
  number('overlay', 0, 90, 40), color('shadeColor'), color('textColor'), number('border', 0, 12, 0), color('borderColor'), { key: 'anchor', kind: 'anchor' },
  // From when and until when buyers see the section.
  { key: 'from', kind: 'datetime' }, { key: 'until', kind: 'datetime' },
];
export interface SectionStyle {
  scheme?: ShopScheme;
  space?: (typeof SECTION_STYLE_OPTIONS)['space'][number];
  width?: (typeof SECTION_STYLE_OPTIONS)['width'][number];
  show?: (typeof SECTION_STYLE_OPTIONS)['show'][number];
  phoneSpace?: (typeof SECTION_STYLE_OPTIONS)['phoneSpace'][number];
  motion?: (typeof SECTION_STYLE_OPTIONS)['motion'][number];
  headings?: (typeof SECTION_STYLE_OPTIONS)['headings'][number];
  inner?: (typeof SECTION_STYLE_OPTIONS)['inner'][number];
  minHeight?: (typeof SECTION_STYLE_OPTIONS)['minHeight'][number];
  back?: (typeof SECTION_STYLE_OPTIONS)['back'][number];
  corners?: (typeof SECTION_STYLE_OPTIONS)['corners'][number];
  shadow?: (typeof SECTION_STYLE_OPTIONS)['shadow'][number];
  backMove?: (typeof SECTION_STYLE_OPTIONS)['backMove'][number];
  backFit?: (typeof SECTION_STYLE_OPTIONS)['backFit'][number];
  backFocus?: (typeof SECTION_STYLE_OPTIONS)['backFocus'][number];
  shadeLook?: (typeof SECTION_STYLE_OPTIONS)['shadeLook'][number];
  breaks?: (typeof SECTION_STYLE_OPTIONS)['breaks'][number];
  titles?: (typeof SECTION_STYLE_OPTIONS)['titles'][number];
  edgeTop?: (typeof SECTION_STYLE_OPTIONS)['edgeTop'][number];
  edgeBottom?: (typeof SECTION_STYLE_OPTIONS)['edgeBottom'][number];
  top?: number;
  bottom?: number;
  roomLeft?: number;
  roomRight?: number;
  backColor?: string;
  backColor2?: string;
  angle?: number;
  backImage?: string;
  overlay?: number;
  shadeColor?: string;
  textColor?: string;
  border?: number;
  borderColor?: string;
  anchor?: string;
  from?: string;
  until?: string;
  /** The owner's own CSS for this section, which shop-css.ts has read without a problem. */
  css?: string;
}

/** Whether a picture in a section can run to the screen's edge: not out of a panel or the box own CSS is kept in, or from content that was made narrower. */
export const reachesEdge = (style: SectionStyle | undefined): boolean => !style
  || (!style.roomLeft && !style.roomRight && (style.width === 'full' || (!style.width && !style.scheme && !style.back && !style.inner && !style.border && !style.shadow && !style.css)));

// ---------------------------------------------------------------------------
// Modules: parts of the shop that are not a section of the home page (a chat
// button, a welcome popup, a phone tab bar), each switched on or off with a
// fixed set of fields, like a section.

export const SHOP_MODULE_IDS = [
  'chat_button', 'tab_bar', 'promo_bar', 'welcome_popup', 'buy_notes', 'size_guide', 'share_buttons', 'back_to_top', 'age_check',
  'pincode_check', 'save_button', 'ask_button', 'stock_alert', 'reviews', 'bought_together',
  'side_cart', 'buy_now', 'photo_zoom', 'color_circles', 'offers', 'cod', 'missing_page', 'lock_screen',
] as const;
export type ShopModuleId = (typeof SHOP_MODULE_IDS)[number];
export const isModuleId = (value: unknown): value is ShopModuleId => typeof value === 'string' && (SHOP_MODULE_IDS as readonly string[]).includes(value);

export const MODULE_SPECS: Record<ShopModuleId, SectionSpec> = {
  /** On unless switched off: every shop had this button before modules existed. */
  chat_button: { fields: [line('buttonLabel', 30), line('message', 200), { key: 'side', kind: 'choice', options: ['right', 'left'] }] },
  /** Without tabs of the owner's own it has the usual five. `label`: its own words for one; `link`: where the "link" tab goes. */
  tab_bar: { fields: [], items: { fields: [choice('tab', 'home', 'shop', 'search', 'cart', 'account', 'whatsapp', 'link'), line('label', 20), { key: 'link', kind: 'link' }], min: 0, max: 5 } },
  promo_bar: { fields: extra(choice('arrows', 'no', 'yes')), items: { fields: [line('text', 90), { key: 'link', kind: 'link' }], min: 1, max: 5 } },
  welcome_popup: {
    fields: [image, line('heading', 80), line('text', 200), line('code', 30), ...button, { key: 'delay', kind: 'number', min: 1, max: 60, default: 5 },
      ...extra(choice('picturePlace', 'top', 'left', 'right'), choice('when', 'time', 'scroll', 'leave'), number('scrollPart', 10, 90, 40), choice('pages', 'all', 'home', 'shop'), choice('often', 'once', 'visit', 'day', 'week'))],
  },
  buy_notes: { fields: [], items: { fields: [{ key: 'icon', kind: 'choice', options: TRUST_ICONS }, line('text', 60)], min: 1, max: 4 } },
  size_guide: { fields: [line('buttonLabel', 30), line('heading', 80), rich('text', 2000), image] },
  share_buttons: { fields: [] },
  back_to_top: { fields: [] },
  age_check: { fields: [{ key: 'minAge', kind: 'number', min: 13, max: 25, default: 18 }, line('heading', 80), line('text', 200)] },
  // Bodhinox's own features on the product page: switched on or off, nothing to set here.
  pincode_check: { fields: [] },
  save_button: { fields: [] },
  ask_button: { fields: [] },
  stock_alert: { fields: [] },
  reviews: { fields: [] },
  bought_together: { fields: [] },
  /** The cart slides in beside the page instead of opening the cart page. */
  side_cart: { fields: [line('note', 120)] },
  /** Straight to checkout with this one product. */
  buy_now: { fields: [line('buttonLabel', 30)] },
  photo_zoom: { fields: [] },
  /** Colors to choose from as circles instead of words. Common names are known (shop-colors.ts); `items` are the shop's own. */
  color_circles: { fields: [choice('circleLook', 'circle', 'square', 'photo'), line('option', 30)], items: { fields: [line('name', 40), { key: 'color', kind: 'color', plain: true }], min: 0, max: 40 } },
  /** The automatic discounts that run (shop-offers.ts), and codes the owner types here: the shop's stored coupons are never told. */
  offers: { fields: [line('heading', 80)], items: { fields: [line('code', 30), line('text', 120)], min: 0, max: 3 } },
  cod: { fields: [] },
  /** The owner's own words, picture and button for "page not found" and for the locked shop (shop-screen-words.ts). Off: the usual words. */
  missing_page: { fields: [line('heading', 80), line('text', 200), image, ...button] },
  lock_screen: { fields: [line('heading', 80), line('text', 200), image, ...button] },
};

export interface ShopModule { on: boolean; settings: FieldValues; items: FieldValues[] }
export type ShopModules = Partial<Record<ShopModuleId, ShopModule>>;

/** Modules every shop had before they could be switched: on until the shop turns them off. */
const MODULES_ON_BY_DEFAULT: ReadonlySet<ShopModuleId> = new Set(['chat_button', 'share_buttons', 'pincode_check', 'save_button', 'ask_button', 'stock_alert', 'reviews', 'bought_together']);

/** The modules in the builder's two lists: the whole shop, and the product page. */
export const MODULE_GROUPS = {
  shop: ['chat_button', 'side_cart', 'tab_bar', 'promo_bar', 'welcome_popup', 'back_to_top', 'age_check', 'missing_page', 'lock_screen'],
  product: ['buy_now', 'photo_zoom', 'color_circles', 'offers', 'buy_notes', 'size_guide', 'pincode_check', 'cod', 'stock_alert', 'save_button', 'ask_button', 'share_buttons', 'reviews', 'bought_together'],
} as const satisfies Record<string, readonly ShopModuleId[]>;

/** A module as it applies to the shop: what was saved, or its default. */
export function moduleOf(modules: ShopModules | undefined, id: ShopModuleId): ShopModule {
  const spec = MODULE_SPECS[id];
  return modules?.[id] ?? { on: MODULES_ON_BY_DEFAULT.has(id), settings: parseValues(spec.fields, {}, id), items: spec.items?.min ? [parseValues(spec.items.fields, {}, id)] : [] };
}

export interface ShopSection {
  id: string;
  type: ShopSectionType;
  hidden: boolean;
  settings: FieldValues;
  items: FieldValues[];
  /** Colors, spacing, width and where it shows; absent when all are the defaults. */
  style?: SectionStyle;
  /** What the owner calls it in the builder; buyers never see it. */
  name?: string;
  /** On a page with a main part of its own (a product, a list, the cart): over that part instead of under it. */
  above?: true;
  /** The id this section shares with its copies on other pages: the builder changes them together (builder-links.ts). Each has its whole content. */
  linked?: string;
  /** Only visitors who come from one of these see it (shop-visitors.ts); absent, everyone. Not a secret: it is in the page's source. */
  visitors?: SectionVisitors;
}

/** Where visitors can come from, told by the address they open or by the site they were on. */
export const VISITOR_PLACES = ['whatsapp', 'instagram', 'facebook', 'google', 'youtube'] as const;
export type VisitorPlace = (typeof VISITOR_PLACES)[number];
/** `words`: utm_source or utm_campaign is one of them, in small or capital letters. */
export interface SectionVisitors { words?: string[]; from?: VisitorPlace[] }
export const VISITOR_WORDS = { most: 3, length: 40 } as const;

/** Whether buyers see a section at this moment, by its dates. */
export const showsAt = ({ style }: Pick<ShopSection, 'style'>, now: number): boolean =>
  (!style?.from || Date.parse(style.from) <= now) && (!style?.until || Date.parse(style.until) > now);

// ---------------------------------------------------------------------------
// Links

export const SHOP_PAGE_SLUGS = ['about', 'contact', 'faq', 'shipping', 'refund', 'privacy', 'terms'] as const;
export type ShopPageSlug = (typeof SHOP_PAGE_SLUGS)[number];
export const POLICY_SLUGS = ['shipping', 'refund', 'privacy', 'terms'] as const;
export type PolicySlug = (typeof POLICY_SLUGS)[number];
export const isPageSlug = (value: unknown): value is ShopPageSlug =>
  typeof value === 'string' && (SHOP_PAGE_SLUGS as readonly string[]).includes(value);

const ANCHOR = new RegExp(`^${SLUG}$`);
/** The id a named section has on the page: never one of the page's own. */
export const anchorId = (anchor: string): string => `s-${anchor}`;

/** A link as stored: a shop path ("/", "/all", "/c/<id>", "/p/<id>", "/collections/<slug>", "/pages/<slug>", "/cart") or an https URL. */
export function parseLink(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new ShopThemeError(field);
  const trimmed = value.trim();
  if (trimmed.startsWith('/')) {
    const path = trimmed.toLowerCase();
    if (!SHOP_PATH.test(path)) throw new ShopThemeError(field);
    return path;
  }
  const url = safeHttpsUrl(trimmed);
  if (!url) throw new ShopThemeError(field);
  return url;
}

/** Menu or footer links without those to a page the owner is hiding. */
export function shownLinks<L extends { link: string; under?: { label: string; link: string }[] }>(links: L[], pages: readonly Pick<ShopCustomPage, 'slug' | 'hidden'>[] | undefined): L[] {
  const open = (l: { link: string }) => !pages?.some((p) => p.hidden && l.link.split('#')[0] === `/pages/${p.slug}`);
  return links.filter(open).map((l) => openPicture(l.under ? { ...l, under: l.under.filter(open) } : l, open));
}

/** Where a stored link goes on the shop at `base` ("/s/<handle>"). */
export function shopHref(link: string | null, base: string): { href: string; external: boolean } | null {
  if (!link) return null;
  if (link.startsWith('/')) {
    const [path, anchor] = link.split('#');
    return { href: `${base}${path === '/' ? '' : path}${anchor ? `#${anchorId(anchor)}` : ''}`, external: false };
  }
  return /^https:\/\//.test(link) ? { href: link, external: true } : null;
}

// ---------------------------------------------------------------------------
// Videos

/** A YouTube video id from a youtube.com or youtu.be link, or null. */
export function youtubeId(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www\.|m\.)/, '');
    const id = host === 'youtu.be' ? u.pathname.slice(1)
      : host === 'youtube.com' ? (u.searchParams.get('v') ?? u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1] ?? null)
        : null;
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Any address of YouTube's, also one without a video: no file can be played from there. */
export const isYoutube = (url: string): boolean => { try { return /^(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(new URL(url).hostname.replace(/\.$/, '')); } catch { return false; } };

/** The address of a video file for behind a section: on a public website, by its name and the usual port. */
export function videoFile(value: unknown): string | null {
  const url = safeHttpsUrl(value);
  if (!url || isYoutube(url)) return null;
  const { hostname, port } = new URL(url), host = hostname.replace(/\.$/, '');
  // The last part of a name starts with a letter; that of an IP address does not.
  return !port && /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(host) && !/(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa|test|invalid)$/.test(host) ? url : null;
}

// ---------------------------------------------------------------------------
// Parsing

const SECTION_ID = /^[a-z0-9]{4,16}$/;
const LINK_ID = /^l[a-z0-9]{4,12}$/;
/** The database holds 131,072 bytes: for the content alone once published, and for a whole draft with the theme in it. */
export const SHOP_CONTENT_LIMITS = { sections: 25, pageSections: 10, customPages: 20, saved: 12, menu: 8, submenu: 8, footerLinks: 12, bytes: 120_000, draftBytes: 128_000, /** Product lists on one page. */ productBlocks: 12, /** Page designs, and the categories, products or collections one is for. */ designs: 10, designFor: 50 } as const;

/** The size of a value as the database counts it: UTF-8, with the space it puts after every comma and colon. */
export function storedBytes(value: unknown): number {
  const json = JSON.stringify(value);
  let spaces = 0, quoted = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ',' || c === ':')) spaces++;
  }
  return new TextEncoder().encode(json).length + spaces;
}

export function paragraphs(value: unknown, max: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ShopThemeError(field);
  // Line breaks kept (at most one blank line in a row); other control characters and half emoji out.
  const cleaned = value.replace(/[\p{Surrogate}\u202d\u202e]/gu, '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned.length > max) throw new ShopThemeError(field);
  return cleaned || null;
}

/** Earliest and latest moments a datetime field accepts. */
export const MOMENT_RANGE = { min: Date.UTC(2020, 0, 1), max: Date.UTC(2100, 0, 1) } as const;

/** An ISO date-time (with a zone) between 2020 and 2100, normalised to UTC, or null. */
export function parseMoment(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) throw new ShopThemeError(field);
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at < MOMENT_RANGE.min || at > MOMENT_RANGE.max) throw new ShopThemeError(field);
  return new Date(at).toISOString();
}

function parseField(field: ShopField, value: unknown, path: string): FieldValue {
  const at = `${path}.${field.key}`;
  switch (field.kind) {
    case 'line': return plainText(value, field.max, at);
    case 'text': return paragraphs(value, field.max, at);
    case 'image': return parseImageRef(value, at);
    case 'link': return parseLink(value, at);
    case 'video': {
      if (value === null || value === undefined || value === '') return null;
      const url = field.file ? videoFile(value) : safeHttpsUrl(value);
      if (!url) throw new ShopThemeError(at);
      return url;
    }
    case 'category': {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string' || !new RegExp(`^${UUID}$`).test(value.toLowerCase())) throw new ShopThemeError(at);
      return value.toLowerCase();
    }
    case 'form':
    case 'product':
    case 'collection': {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string' || !new RegExp(`^${UUID}$`).test(value.toLowerCase())) throw new ShopThemeError(at);
      return value.toLowerCase();
    }
    case 'choice': {
      if (value === null || value === undefined || value === '') return field.options[0];
      if (typeof value !== 'string' || !field.options.includes(value)) throw new ShopThemeError(at);
      return value;
    }
    case 'number': {
      if (value === null || value === undefined || value === '') return field.default;
      if (!Number.isInteger(value) || (value as number) < field.min || (value as number) > field.max) throw new ShopThemeError(at);
      return value as number;
    }
    case 'datetime': return parseMoment(value, at);
    case 'color': return parseColor(value, at, field.plain);
    case 'anchor': {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string' || !ANCHOR.test(value)) throw new ShopThemeError(at);
      return value;
    }
  }
}

function parseValues(fields: ShopField[], raw: unknown, path: string): FieldValues {
  const source = isObject(raw) ? raw : {};
  return Object.fromEntries(fields.flatMap((f) => {
    const value = parseField(f, source[f.key], path);
    return f.extra && value === parseField(f, null, path) ? [] : [[f.key, value]];
  }));
}

/** Nothing when it is for everyone. */
function parseVisitors(raw: unknown, path: string): SectionVisitors | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new ShopThemeError(path);
  const list = (key: 'words' | 'from'): unknown[] => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value)) throw new ShopThemeError(`${path}.${key}`);
    return value;
  };
  const words: string[] = [];
  list('words').forEach((value, i) => {
    const word = plainText(value, VISITOR_WORDS.length, `${path}.words.${i}`);
    if (word && !words.some((w) => w.toLowerCase() === word.toLowerCase())) words.push(word);
  });
  if (words.length > VISITOR_WORDS.most) throw new ShopThemeError(`${path}.words`);
  const places = list('from');
  places.forEach((place, i) => { if (!(VISITOR_PLACES as readonly unknown[]).includes(place)) throw new ShopThemeError(`${path}.from.${i}`); });
  const from = VISITOR_PLACES.filter((place) => places.includes(place));
  return words.length || from.length ? { ...(words.length && { words }), ...(from.length && { from }) } : undefined;
}

export function parseSection(raw: unknown, path: string): ShopSection {
  if (!isObject(raw)) throw new ShopThemeError(path);
  if (typeof raw.id !== 'string' || !SECTION_ID.test(raw.id)) throw new ShopThemeError(`${path}.id`);
  if (!isSectionType(raw.type)) throw new ShopThemeError(`${path}.type`);
  const spec = SECTION_SPECS[raw.type];
  const style = parseStyle(raw.style, `${path}.style`);
  const name = plainText(raw.name, 40, `${path}.name`);
  const visitors = parseVisitors(raw.visitors, `${path}.visitors`);
  const linked = raw.linked === undefined || raw.linked === null || raw.linked === '' ? null : raw.linked;
  if (linked !== null && (typeof linked !== 'string' || !LINK_ID.test(linked))) throw new ShopThemeError(`${path}.linked`);
  return {
    id: raw.id, type: raw.type, hidden: raw.hidden === true, settings: parseValues(spec.fields, raw.settings, `${path}.settings`), items: parseItems(spec, raw.items, path),
    ...(style && { style }), ...(name && { name }), ...(raw.above === true && { above: true as const }), ...(linked && { linked }), ...(visitors && { visitors }),
  };
}

/** A link on one section only, or to one of another type, says nothing: it is taken off these sections, which were just read. */
function dropLoneLinks(sections: ShopSection[]): void {
  const copies = (a: ShopSection) => sections.filter((b) => b.linked === a.linked && b.type === a.type).length;
  for (const section of sections.filter((s) => s.linked && copies(s) < 2)) delete section.linked;
}

/** A section as it is where there is no main part to stand over. */
export function withoutPlace(section: ShopSection): ShopSection {
  if (!section.above) return section;
  const rest = { ...section };
  delete rest.above;
  return rest;
}

function parseItems(spec: SectionSpec, raw: unknown, path: string): FieldValues[] {
  if (!spec.items) return [];
  if (!Array.isArray(raw) || raw.length > spec.items.max) throw new ShopThemeError(`${path}.items`);
  const { items } = spec;
  if (!items.kinds) return raw.map((item, i) => parseValues(items.fields, item, `${path}.items.${i}`));
  // A piece of a blank section: only what differs from its kind's defaults is kept, so a full page stays small.
  return parseGroups(raw.map((item, i) => {
    const fields = fieldsOf(items, item), at = `${path}.items.${i}`;
    if (fields.length === items.fields.length) throw new ShopThemeError(`${at}.kind`);
    const values = parseValues(fields, item, at), empty = parseValues(fields, {}, at);
    return { ...Object.fromEntries(Object.entries(values).filter(([key, value]) => key === 'kind' || value !== empty[key])), ...parseExtras(item, values.kind, at) };
  }), path);
}

/** A section's style choices; defaults are left out, so a section that uses none is stored as before. */
function parseStyle(raw: unknown, path: string): SectionStyle | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, FieldValue> = {};
  for (const [key, options] of Object.entries(SECTION_STYLE_OPTIONS)) {
    const value = raw[key];
    if (value === null || value === undefined || value === options[0]) continue;
    if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) throw new ShopThemeError(`${path}.${key}`);
    out[key] = value;
  }
  for (const field of SECTION_DESIGN_FIELDS) {
    const value = parseField(field, raw[field.key], path);
    if (value !== null && !(field.kind === 'number' && value === field.default)) out[field.key] = value;
  }
  if (raw.css !== null && raw.css !== undefined && raw.css !== '') {
    if (typeof raw.css !== 'string' || parseOwnCss(raw.css).problems.length) throw new ShopThemeError(`${path}.css`);
    const css = tidyCss(raw.css);
    if (css) out.css = css;
  }
  return Object.keys(out).length ? out as SectionStyle : undefined;
}

function parseModules(raw: unknown): ShopModules | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new ShopThemeError('modules');
  const out: ShopModules = {};
  for (const id of SHOP_MODULE_IDS) {
    const entry = raw[id];
    if (!isObject(entry)) continue;
    const spec = MODULE_SPECS[id];
    out[id] = { on: entry.on === true, settings: parseValues(spec.fields, entry.settings, `modules.${id}.settings`), items: parseItems(spec, entry.items ?? [], `modules.${id}`) };
  }
  return Object.keys(out).length ? out : undefined;
}

/** `under`: the links that open below one of the top menu's. */
export interface ShopMenuLink extends MenuExtras { label: string; link: string; under?: { label: string; link: string; badge?: string }[] }

/** `nested`: how many links can be under each. `inMenu`: of the top menu, whose entries can have more than words and a link (shop-menu.ts). */
export function parseLinks(raw: unknown, max: number, path: string, nested = 0, inMenu = nested > 0): ShopMenuLink[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > max) throw new ShopThemeError(path);
  return raw.map((item, i) => {
    const label = plainText(isObject(item) ? item.label : null, 40, `${path}.${i}.label`);
    const link = parseLink(isObject(item) ? item.link : null, `${path}.${i}.link`);
    if (!label || !link) throw new ShopThemeError(`${path}.${i}`);
    const under = nested && isObject(item) ? parseLinks(item.under, nested, `${path}.${i}.under`, 0, true) : [];
    return { label, link, ...(under.length && { under }), ...(inMenu && isObject(item) && parseMenuExtras(item, `${path}.${i}`, nested > 0)) };
  });
}

export interface ShopFooter extends FooterExtras {
  text: string | null;
  links: ShopMenuLink[];
  contact: { phone: string | null; email: string | null; address: string | null; hours: string | null };
}

export interface ShopPages {
  about: { title: string | null; body: string | null; image: string | null };
  contact: { title: string | null; body: string | null };
  faq: { title: string | null; items: Array<{ question: string; answer: string }> };
}

/**
 * Pages with their own main content that can have sections over and under it. `missing`: what an address with nothing behind it shows.
 * The store pages (About, Contact, FAQ and the policies) are here by their slugs, and `track` is the buyer's order status page.
 */
export const DESIGNED_PAGES = ['product', 'catalogue', 'cart', 'search', 'account', 'missing', ...SHOP_PAGE_SLUGS, 'track'] as const;
/** Whether the chat button stands at the left, where it stands at all. */
export function chatOnLeft(modules: ShopModules | undefined): boolean {
  const { on, settings } = moduleOf(modules, 'chat_button');
  return on && settings.side === 'left';
}
/** Where own CSS can be used: only here, so a new section or block has none until someone decides. Nothing with a price, products, a search field or a sign-up is in these lists, nor a popup, whose window has other colors than the section. */
export const OWN_CSS_SECTIONS: ReadonlySet<ShopSectionType> = new Set([
  'announcement', 'banner', 'slideshow', 'categories', 'image_text', 'testimonials', 'faq', 'video', 'text', 'whatsapp', 'offer', 'trust_badges', 'logo_strip', 'gallery',
  'columns', 'collage', 'collection_list', 'stats', 'marquee', 'before_after', 'steps', 'contact', 'quote', 'divider', 'blocks', 'shop_reviews', 'blog_posts', 'content_tabs', 'branches',
]);
export const OWN_CSS_BLOCKS: ReadonlySet<BlockKind> = new Set([
  'heading', 'text', 'image', 'button', 'video', 'icon', 'chat', 'line', 'list', 'fold', 'quote', 'label', 'countdown', 'social', 'group', 'pay', 'copyright', 'details', 'hours', 'tabs', 'reviews',
]);
/** Whether a section's own CSS is drawn: never on the pages where a buyer pays or signs in, and not while any block in it, also a hidden one, is not in the list. */
export const takesOwnCss = (page: string, { type, items }: Pick<ShopSection, 'type' | 'items'>): boolean => page !== 'cart' && page !== 'account'
  && OWN_CSS_SECTIONS.has(type) && (type !== 'blocks' || items.every((item) => OWN_CSS_BLOCKS.has((item.kind ?? 'heading') as BlockKind)));
export type DesignedPage = (typeof DESIGNED_PAGES)[number];

/** What the product page says beside the photos, in its usual order. */
export const PRODUCT_PARTS = [
  'title', 'price', 'offers', 'options', 'size_guide', 'stock', 'buy', 'notes', 'share', 'pincode', 'cod', 'save', 'alert', 'description', 'details', 'disclosure',
] as const;
export type ProductPart = (typeof PRODUCT_PARTS)[number];
/** These can be moved, never left out: without them a product cannot be told, chosen or bought, and the last is the seller's duty to say. */
export const FIXED_PARTS: ReadonlySet<ProductPart> = new Set(['title', 'options', 'buy', 'disclosure']);
/** The parts a module switches on and off for the whole shop. */
export const PART_MODULES: Partial<Record<ProductPart, readonly ShopModuleId[]>> = {
  offers: ['offers'], cod: ['cod'], size_guide: ['size_guide'], notes: ['buy_notes'], share: ['share_buttons', 'ask_button'], pincode: ['pincode_check'], save: ['save_button'], alert: ['stock_alert'],
};
/** Whether a part that modules switch on is on this product page: one of them is, and the page does not leave the part out. */
export const partIsOn = (part: ProductPart, modules: ShopModules | undefined, page: ProductPage | undefined): boolean =>
  !page?.off?.includes(part) && (PART_MODULES[part]?.some((id) => moduleOf(modules, id).on) ?? true);
/** How the product page is put together; only what differs from the usual is kept. */
export interface ProductPage { order?: ProductPart[]; off?: ProductPart[]; /** The photos on the right on wide screens. */ side?: 'right' }

/** Every part in the page's order. One the saved order does not know yet comes after the part it usually follows. */
export function partsInOrder(page: ProductPage | undefined): ProductPart[] {
  const order = [...(page?.order ?? [])];
  PRODUCT_PARTS.forEach((part, i) => { if (!order.includes(part)) order.splice(i ? order.indexOf(PRODUCT_PARTS[i - 1]) + 1 : 0, 0, part); });
  return order;
}

/** What a product list offers over its products. A collection and the search results have no price and option filter. */
export const LIST_PARTS = ['sort', 'price', 'option', 'stock', 'sale', 'brand', 'type', 'tag', 'rating', 'count'] as const;
export type ListPart = (typeof LIST_PARTS)[number];
export const LIST_COLUMNS = [2, 3, 4, 5] as const;
/** How the pages with a list of products are put together (all products, a category, a collection, search); only what differs from the usual is kept. */
export interface ListPage {
  off?: ListPart[];
  /** Cards in a row on wide screens, when not the theme's number. */
  columns?: (typeof LIST_COLUMNS)[number];
  /** One card in a row on phones. */
  phone?: 1;
  /** The filters beside the products on wide screens, and folded on phones. */
  filters?: 'side';
  /** Sorting and filters on "All products" too, which has none unless they are asked for. Of the usual list only. */
  all?: true;
  /** The sale badge on the cards. */
  sale?: true;
  /** A button on the cards: adds the product, or opens it when there is something to choose. */
  quick?: true;
  /** What is sold out comes last, in every sort. */
  soldOutLast?: true;
  /** "Show more" adds the next page in place; not stored for the usual page links. */
  listMore?: 'button';
  /** A filter by tag. Only when it is asked for: a shop's tags may be its own notes. */
  tags?: true;
}

/** The parts a list goes without. */
export const listOff = (list: ListPage | undefined): ListPart[] => [...(list?.off ?? []).filter((part) => part !== 'tag'), ...(list?.tags ? [] : ['tag' as const])];

/** Another design of the product page or of the lists, for some products, categories or collections. */
export interface PageDesign {
  id: string;
  name: string;
  page: 'product' | 'catalogue';
  /** With their sub-categories. */
  categories: string[];
  /** Of a product page. */
  products: string[];
  /** Of a list. */
  collections: string[];
  product?: ProductPage;
  list?: ListPage;
  sections: ShopSection[];
}

/** What a product or list page is about, to find the design made for it. */
export interface PageSubject { product?: string; collection?: string; category?: string | null; /** The category over that one. */ parent?: string | null }
/** The design for a page: the one that names it, else its category's, else that of the category over it. */
export function designFor(designs: readonly PageDesign[] | undefined, page: PageDesign['page'], of: PageSubject): PageDesign | undefined {
  const mine = designs?.filter((d) => d.page === page) ?? [];
  const naming = (key: 'products' | 'collections' | 'categories', id: string | null | undefined) => (id ? mine.find((d) => d[key].includes(id)) : undefined);
  return naming('products', of.product) ?? naming('collections', of.collection) ?? naming('categories', of.category) ?? naming('categories', of.parent);
}

/** What a search engine or a shared link shows for a page. Empty parts use the page's own words. */
export interface ShopSeo { title: string | null; description: string | null; image: string | null }
/** A page the shop built itself, at /pages/<slug>. Hidden pages answer "not found". */
export interface ShopCustomPage {
  id: string; slug: string; title: string; hidden: boolean; seo: ShopSeo; sections: ShopSection[];
  /** Only the logo, or nothing, instead of the shop's header and footer. Absent: the usual ones. */
  frame?: 'logo' | 'none';
}
/** A section kept to use again; using it makes a copy. */
export interface SavedSection { id: string; name: string; section: ShopSection }

/** Everything the editor manages besides the template and brand settings. */
export interface ShopContent {
  sections: ShopSection[];
  menu: ShopMenuLink[];
  footer: ShopFooter;
  pages: ShopPages;
  /** An extra note the shop adds under each generated policy page. */
  policies: Record<PolicySlug, string | null>;
  /** Switched parts of the shop (chat button, popup, tab bar...). Absent until one is changed. */
  modules?: ShopModules;
  /** Sections over and under the main content of the pages that have one. Absent until one is added. */
  pageSections?: Partial<Record<DesignedPage, ShopSection[]>>;
  /** The shop's own pages. Absent until one is added. */
  customPages?: ShopCustomPage[];
  /** How the product page is put together. Absent until it is changed. */
  productPage?: ProductPage;
  /** How the product lists are put together. Absent until it is changed. */
  listPage?: ListPage;
  /** Designs for some products, categories or collections. Absent until one is added. */
  designs?: PageDesign[];
  /** The home page in search results and shared links. */
  seo?: ShopSeo;
  /** Groups of words that mean the same to the shop's search. */
  searchWords?: SearchWords;
  /** The languages of the shop's own words, the first one its own; left out: as the app is set. */
  languages?: ShopLocale[];
  saved?: SavedSection[];
}

/** The editor's draft: template, brand settings and content together. */
export interface ShopDocument extends ShopContent {
  template: ShopTemplateId;
  theme: ShopThemeSettings;
}

const EMAIL = /^[^\s@<>()]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

function parseFooter(raw: unknown): ShopFooter {
  const f = isObject(raw) ? raw : {};
  const c = isObject(f.contact) ? f.contact : {};
  const email = plainText(c.email, 120, 'footer.contact.email');
  if (email && !EMAIL.test(email)) throw new ShopThemeError('footer.contact.email');
  const phone = plainText(c.phone, 24, 'footer.contact.phone');
  if (phone && !/^\+?[0-9 ()-]{6,24}$/.test(phone)) throw new ShopThemeError('footer.contact.phone');
  return {
    text: plainText(f.text, 300, 'footer.text'),
    links: parseLinks(f.links, SHOP_CONTENT_LIMITS.footerLinks, 'footer.links'),
    contact: { phone, email: email?.toLowerCase() ?? null, address: paragraphs(c.address, 300, 'footer.contact.address'), hours: plainText(c.hours, 120, 'footer.contact.hours') },
    ...parseFooterExtras(f),
  };
}

function parsePages(raw: unknown): ShopPages {
  const p = isObject(raw) ? raw : {};
  const about = isObject(p.about) ? p.about : {};
  const contact = isObject(p.contact) ? p.contact : {};
  const faq = isObject(p.faq) ? p.faq : {};
  if (faq.items !== undefined && faq.items !== null && (!Array.isArray(faq.items) || faq.items.length > 30)) throw new ShopThemeError('pages.faq.items');
  const items = (Array.isArray(faq.items) ? faq.items : []).map((item, i) => ({
    question: plainText(isObject(item) ? item.question : null, 160, `pages.faq.items.${i}.question`),
    answer: paragraphs(isObject(item) ? item.answer : null, 1000, `pages.faq.items.${i}.answer`),
  })).filter((item, i): item is { question: string; answer: string } => {
    // Half a question is a mistake to point at, not something to drop quietly.
    if (!item.question !== !item.answer) throw new ShopThemeError(`pages.faq.items.${i}.${item.question ? 'answer' : 'question'}`);
    return !!item.question && !!item.answer;
  });
  return {
    about: { title: plainText(about.title, 80, 'pages.about.title'), body: paragraphs(about.body, 5000, 'pages.about.body'), image: parseImageRef(about.image, 'pages.about.image') },
    contact: { title: plainText(contact.title, 80, 'pages.contact.title'), body: paragraphs(contact.body, 2000, 'pages.contact.body') },
    faq: { title: plainText(faq.title, 80, 'pages.faq.title'), items },
  };
}

function parsePolicies(raw: unknown): Record<PolicySlug, string | null> {
  const p = isObject(raw) ? raw : {};
  return Object.fromEntries(POLICY_SLUGS.map((slug) => [slug, paragraphs(p[slug], 4000, `policies.${slug}`)])) as Record<PolicySlug, string | null>;
}

/** `beside`: the page has a main part, which sections can stand over. */
function parseSections(raw: unknown, max: number, path: string, beside = false): ShopSection[] {
  if (!Array.isArray(raw) || raw.length > max) throw new ShopThemeError(path);
  const sections = raw.map((s, i) => (beside ? parseSection(s, `${path}.${i}`) : withoutPlace(parseSection(s, `${path}.${i}`))));
  if (new Set(sections.map((s) => s.id)).size !== sections.length) throw new ShopThemeError(`${path}.id`);
  // Each list of products or reviews is a read of its own and up to twelve cards on every visit.
  let lists = 0;
  sections.forEach((s, i) => {
    if (s.type === 'blocks') lists += s.items.filter((item) => item.kind === 'products' || item.kind === 'reviews').length;
    if (lists > SHOP_CONTENT_LIMITS.productBlocks) throw new ShopThemeError(`${path}.${i}.items`);
  });
  return sections;
}

function parsePageSections(raw: unknown): ShopContent['pageSections'] {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new ShopThemeError('pageSections');
  const out: NonNullable<ShopContent['pageSections']> = {};
  for (const page of DESIGNED_PAGES) {
    const sections = parseSections(raw[page] ?? [], SHOP_CONTENT_LIMITS.pageSections, `pageSections.${page}`, true);
    if (sections.length) out[page] = sections;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseProductPage(raw: unknown, path: string): ProductPage | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new ShopThemeError(path);
  const parts = (key: 'order' | 'off'): ProductPart[] => {
    const list = raw[key] ?? [];
    if (!Array.isArray(list) || list.some((part) => !(PRODUCT_PARTS as readonly unknown[]).includes(part)) || new Set(list).size !== list.length) throw new ShopThemeError(`${path}.${key}`);
    return list as ProductPart[];
  };
  const order = parts('order'), off = parts('off');
  if (off.some((part) => FIXED_PARTS.has(part))) throw new ShopThemeError(`${path}.off`);
  if (raw.side !== undefined && raw.side !== null && raw.side !== 'left' && raw.side !== 'right') throw new ShopThemeError(`${path}.side`);
  const full = partsInOrder({ order });
  const page: ProductPage = {
    ...(order.length && full.some((part, i) => part !== PRODUCT_PARTS[i]) && { order: full }), ...(off.length && { off }), ...(raw.side === 'right' && { side: 'right' as const }),
  };
  return Object.keys(page).length ? page : undefined;
}

function parseListPage(raw: unknown, path: string, usual: boolean): ListPage | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new ShopThemeError(path);
  const off = raw.off ?? [];
  if (!Array.isArray(off) || off.some((part) => !(LIST_PARTS as readonly unknown[]).includes(part)) || new Set(off).size !== off.length) throw new ShopThemeError(`${path}.off`);
  const oneOf = (key: Exclude<keyof ListPage, 'off'>, allowed: readonly unknown[]) => {
    const value = raw[key];
    if (value === undefined || value === null || value === false) return {};
    if (!allowed.includes(value)) throw new ShopThemeError(`${path}.${key}`);
    return { [key]: value };
  };
  const page = {
    ...(off.length && { off: off as ListPart[] }), ...oneOf('columns', LIST_COLUMNS), ...oneOf('phone', [1]), ...oneOf('filters', ['side']),
    ...(usual && oneOf('all', [true])), ...oneOf('sale', [true]), ...oneOf('quick', [true]),
    ...oneOf('soldOutLast', [true]), ...oneOf('listMore', ['button']), ...oneOf('tags', [true]),
  } as ListPage;
  return Object.keys(page).length ? page : undefined;
}

function parseDesign(raw: unknown, path: string): PageDesign {
  if (!isObject(raw)) throw new ShopThemeError(path);
  if (typeof raw.id !== 'string' || !SECTION_ID.test(raw.id)) throw new ShopThemeError(`${path}.id`);
  const name = plainText(raw.name, 60, `${path}.name`);
  if (!name) throw new ShopThemeError(`${path}.name`);
  if (raw.page !== 'product' && raw.page !== 'catalogue') throw new ShopThemeError(`${path}.page`);
  const ids = (key: 'categories' | 'products' | 'collections'): string[] => {
    const list = raw[key] ?? [];
    if (!Array.isArray(list) || list.length > SHOP_CONTENT_LIMITS.designFor) throw new ShopThemeError(`${path}.${key}`);
    return [...new Set(list.map((id) => {
      if (typeof id !== 'string' || !new RegExp(`^${UUID}$`).test(id.toLowerCase())) throw new ShopThemeError(`${path}.${key}`);
      return id.toLowerCase();
    }))];
  };
  const ofProduct = raw.page === 'product';
  const product = ofProduct ? parseProductPage(raw.product, `${path}.product`) : undefined;
  const list = ofProduct ? undefined : parseListPage(raw.list, `${path}.list`, false);
  return {
    id: raw.id, name, page: raw.page, categories: ids('categories'), products: ofProduct ? ids('products') : [], collections: ofProduct ? [] : ids('collections'),
    ...(product && { product }), ...(list && { list }), sections: parseSections(raw.sections ?? [], SHOP_CONTENT_LIMITS.pageSections, `${path}.sections`, true),
  };
}

function parseDesigns(raw: unknown): PageDesign[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > SHOP_CONTENT_LIMITS.designs) throw new ShopThemeError('designs');
  const designs = raw.map((design, i) => parseDesign(design, `designs.${i}`));
  designs.forEach((design, i) => { if (designs.findIndex((d) => d.id === design.id) !== i) throw new ShopThemeError(`designs.${i}.id`); });
  return designs.length ? designs : undefined;
}

function parseSeo(raw: unknown, path: string): ShopSeo {
  const r = isObject(raw) ? raw : {};
  return { title: plainText(r.title, 70, `${path}.title`), description: plainText(r.description, 170, `${path}.description`), image: parseImageRef(r.image, `${path}.image`) };
}
const hasSeo = (seo: ShopSeo): boolean => !!(seo.title || seo.description || seo.image);

/** An address a page of the shop's own may have: not one of the fixed pages. */
export const isCustomPageSlug = (value: unknown): value is string => isSlug(value) && !isPageSlug(value);

function parseCustomPage(raw: unknown, path: string): ShopCustomPage {
  if (!isObject(raw)) throw new ShopThemeError(path);
  if (typeof raw.id !== 'string' || !SECTION_ID.test(raw.id)) throw new ShopThemeError(`${path}.id`);
  if (!isCustomPageSlug(raw.slug)) throw new ShopThemeError(`${path}.slug`);
  const title = plainText(raw.title, 80, `${path}.title`);
  if (!title) throw new ShopThemeError(`${path}.title`);
  return { id: raw.id, slug: raw.slug, title, hidden: raw.hidden === true, seo: parseSeo(raw.seo, `${path}.seo`), sections: parseSections(raw.sections ?? [], SHOP_CONTENT_LIMITS.sections, `${path}.sections`),
    ...((raw.frame === 'logo' || raw.frame === 'none') && { frame: raw.frame }) };
}

function parseCustomPages(raw: unknown): ShopCustomPage[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > SHOP_CONTENT_LIMITS.customPages) throw new ShopThemeError('customPages');
  const pages = raw.map((page, i) => parseCustomPage(page, `customPages.${i}`));
  pages.forEach((page, i) => {
    if (pages.findIndex((p) => p.slug === page.slug) !== i) throw new ShopThemeError(`customPages.${i}.slug`);
    if (pages.findIndex((p) => p.id === page.id) !== i) throw new ShopThemeError(`customPages.${i}.id`);
  });
  return pages.length ? pages : undefined;
}

function parseSaved(raw: unknown): SavedSection[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > SHOP_CONTENT_LIMITS.saved) throw new ShopThemeError('saved');
  const saved = raw.map((entry, i) => {
    const path = `saved.${i}`;
    if (!isObject(entry) || typeof entry.id !== 'string' || !SECTION_ID.test(entry.id)) throw new ShopThemeError(`${path}.id`);
    const name = plainText(entry.name, 60, `${path}.name`);
    if (!name) throw new ShopThemeError(`${path}.name`);
    const section = withoutPlace(parseSection(entry.section, `${path}.section`));
    // A kept section is a copy of its own.
    delete section.linked;
    return { id: entry.id, name, section };
  });
  return saved.length ? saved : undefined;
}

/** Validate content from the editor. A bad value throws ShopThemeError with its path. `sized` false: read back without the size limit. */
export function parseShopContent(input: unknown, sized = true): ShopContent {
  if (!isObject(input)) throw new ShopThemeError('document');
  const content: ShopContent = {
    sections: parseSections(input.sections ?? [], SHOP_CONTENT_LIMITS.sections, 'sections'),
    menu: parseLinks(input.menu, SHOP_CONTENT_LIMITS.menu, 'menu', SHOP_CONTENT_LIMITS.submenu),
    footer: parseFooter(input.footer),
    pages: parsePages(input.pages),
    policies: parsePolicies(input.policies),
  };
  const modules = parseModules(input.modules);
  if (modules) content.modules = modules;
  const pageSections = parsePageSections(input.pageSections);
  if (pageSections) content.pageSections = pageSections;
  const customPages = parseCustomPages(input.customPages);
  if (customPages) content.customPages = customPages;
  const productPage = parseProductPage(input.productPage, 'productPage');
  if (productPage) content.productPage = productPage;
  const listPage = parseListPage(input.listPage, 'listPage', true);
  if (listPage) content.listPage = listPage;
  const designs = parseDesigns(input.designs);
  if (designs) content.designs = designs;
  const seo = parseSeo(input.seo, 'seo');
  if (hasSeo(seo)) content.seo = seo;
  const words = parseSearchWords(input.searchWords);
  if (words) content.searchWords = words;
  const languages = parseLanguages(input.languages);
  if (languages) content.languages = languages;
  const saved = parseSaved(input.saved);
  if (saved) content.saved = saved;
  dropLoneLinks(allSections(content));
  if (sized && storedBytes(content) > SHOP_CONTENT_LIMITS.bytes) throw new ShopThemeError('document');
  return content;
}

function parseLanguages(raw: unknown): ShopLocale[] | undefined {
  const languages = readShopLanguages(raw);
  if (!languages) throw new ShopThemeError('languages');
  return languages.length ? languages : undefined;
}

function parseSearchWords(raw: unknown): SearchWords | undefined {
  const words = raw === undefined || raw === null ? [] : readSearchWords(raw);
  if (!words) throw new ShopThemeError('searchWords');
  return words.length ? words : undefined;
}

/** Validate a whole draft (template, brand settings and content). */
export function parseShopDocument(input: unknown, sized = true): ShopDocument {
  if (!isObject(input)) throw new ShopThemeError('document');
  if (!isShopTemplateId(input.template)) throw new ShopThemeError('template');
  const doc: ShopDocument = { template: input.template, theme: parseThemeSettings(input.theme ?? {}), ...parseShopContent(input, sized) };
  if (sized) checkThemeSize(doc.theme);
  // The draft is stored in one column with the theme, so the two together must fit too.
  if (sized && storedBytes(doc) > SHOP_CONTENT_LIMITS.draftBytes) throw new ShopThemeError('document');
  return doc;
}

/** The sections a template starts with: the Phase 1 home page (banner, categories, featured products). */
export function defaultSections(): ShopSection[] {
  return [
    { id: 'banner1', type: 'banner', hidden: false, settings: parseValues(SECTION_SPECS.banner.fields, {}, 'd'), items: [] },
    { id: 'cats1', type: 'categories', hidden: false, settings: parseValues(SECTION_SPECS.categories.fields, {}, 'd'), items: [] },
    { id: 'grid1', type: 'product_grid', hidden: false, settings: parseValues(SECTION_SPECS.product_grid.fields, {}, 'd'), items: [] },
  ];
}

/** What a new blank section starts with, so there is something to type over. */
const FIRST_BLOCKS: BlockKind[] = ['heading', 'text', 'button'];

/** A new section of `type` with empty settings (and one empty block when it has blocks). */
export function newSection(type: ShopSectionType, id: string): ShopSection {
  const spec = SECTION_SPECS[type];
  return {
    id, type, hidden: false, settings: parseValues(spec.fields, {}, 'n'),
    items: spec.items?.kinds ? FIRST_BLOCKS.map((kind) => ({ kind })) : spec.items?.min ? [parseValues(spec.items.fields, {}, 'n')] : [],
  };
}

export const emptyContent = (): ShopContent => ({
  sections: defaultSections(), menu: [], footer: parseFooter({}), pages: parsePages({}), policies: parsePolicies({}),
});

/**
 * Stored content read back leniently: a section, menu, footer or page that no
 * longer validates is dropped, never rendered. `{}` (a shop from before the
 * editor) is the template's default home page.
 */
export function readShopContent(raw: unknown): ShopContent {
  const stored = withoutRefused(raw);
  if (!isObject(stored) || stored.sections === undefined) return { ...emptyContent(), ...(isObject(stored) ? softRest(stored) : {}) };
  const sections = Array.isArray(stored.sections)
    ? stored.sections.slice(0, SHOP_CONTENT_LIMITS.sections).flatMap((s, i) => { try { return [parseSection(s, `sections.${i}`)]; } catch { return []; } })
    : [];
  const unique = sections.filter((s, i) => sections.findIndex((o) => o.id === s.id) === i);
  return { ...emptyContent(), ...softRest(stored), sections: unique };
}

/** Own CSS, or a video behind a section, that today's rules refuse goes by itself: not its section, and not the whole draft. */
export function withoutRefused(stored: unknown): unknown {
  if (Array.isArray(stored)) return stored.map(withoutRefused);
  if (!isObject(stored)) return stored;
  return Object.fromEntries(Object.entries(stored).flatMap(([key, value]) => ((key === 'css' && typeof value === 'string' && parseOwnCss(value).problems.length) || (key === 'backVideo' && value && !videoFile(value)) ? [] : [[key, withoutRefused(value)]])));
}

function softRest(stored: Record<string, unknown>): Partial<ShopContent> {
  const out: Partial<ShopContent> = {};
  const attempt = <K extends keyof ShopContent>(key: K, parse: () => ShopContent[K]) => {
    try { out[key] = parse(); } catch { /* dropped */ }
  };
  attempt('menu', () => parseLinks(stored.menu, SHOP_CONTENT_LIMITS.menu, 'menu', SHOP_CONTENT_LIMITS.submenu));
  attempt('footer', () => parseFooter(stored.footer));
  attempt('pages', () => parsePages(stored.pages));
  attempt('policies', () => parsePolicies(stored.policies));
  if (stored.modules !== undefined) attempt('modules', () => parseModules(stored.modules));
  if (stored.pageSections !== undefined) attempt('pageSections', () => parsePageSections(stored.pageSections));
  // One page that no longer validates does not take the others with it.
  if (Array.isArray(stored.customPages)) attempt('customPages', () => parseCustomPages((stored.customPages as unknown[]).filter((page) => { try { return !!parseCustomPage(page, 'p'); } catch { return false; } })));
  if (stored.productPage !== undefined) attempt('productPage', () => parseProductPage(stored.productPage, 'productPage'));
  if (stored.listPage !== undefined) attempt('listPage', () => parseListPage(stored.listPage, 'listPage', true));
  if (Array.isArray(stored.designs)) attempt('designs', () => parseDesigns((stored.designs as unknown[]).filter((design) => { try { return !!parseDesign(design, 'd'); } catch { return false; } })));
  if (stored.seo !== undefined) attempt('seo', () => parseSeo(stored.seo, 'seo'));
  if (stored.languages !== undefined) attempt('languages', () => parseLanguages(stored.languages));
  if (stored.searchWords !== undefined) attempt('searchWords', () => parseSearchWords(stored.searchWords));
  if (stored.saved !== undefined) attempt('saved', () => parseSaved(stored.saved));
  return out;
}

export function readShopDocument(stored: unknown, fallback: { template: unknown; theme: unknown; document: unknown }): ShopDocument {
  if (isObject(stored)) {
    try {
      // A draft from before today's size limit still opens; saving it asks for less.
      return parseShopDocument(withoutRefused(stored), false);
    } catch { /* fall through to the published state */ }
  }
  let theme: ShopThemeSettings;
  try { theme = parseThemeSettings(fallback.theme ?? {}); } catch { theme = parseThemeSettings({}); }
  return { template: isShopTemplateId(fallback.template) ? fallback.template : 'wellness', theme, ...readShopContent(fallback.document) };
}

/** The content part of a draft, as stored in shop_storefronts.document. */
export const contentOf = (doc: ShopDocument): ShopContent =>
  ({ sections: doc.sections, menu: doc.menu, footer: doc.footer, pages: doc.pages, policies: doc.policies,
    ...(doc.modules && { modules: doc.modules }), ...(doc.pageSections && { pageSections: doc.pageSections }),
    ...(doc.customPages && { customPages: doc.customPages }), ...(doc.productPage && { productPage: doc.productPage }), ...(doc.listPage && { listPage: doc.listPage }), ...(doc.designs && { designs: doc.designs }),
    ...(doc.seo && { seo: doc.seo }), ...(doc.searchWords && { searchWords: doc.searchWords }), ...(doc.languages && { languages: doc.languages }), ...(doc.saved && { saved: doc.saved }) });

/** Every section of the shop, whatever page it is on. */
export const allSections = (content: ShopContent): ShopSection[] =>
  [...content.sections, ...DESIGNED_PAGES.flatMap((page) => content.pageSections?.[page] ?? []), ...(content.designs ?? []).flatMap((design) => design.sections), ...(content.customPages ?? []).flatMap((page) => page.sections)];

// ---------------------------------------------------------------------------
// Colors that follow the palette

function drawnValues<V extends object>(fields: readonly ShopField[], values: V, palette: Palette): V {
  const linked = fields.flatMap((f) => {
    const value = f.kind === 'color' && (values as FieldValues)[f.key];
    return typeof value === 'string' && value.startsWith('@') ? [[f.key, resolveColor(value, palette)]] : [];
  });
  return linked.length ? { ...values, ...Object.fromEntries(linked) } : values;
}

/** A section as it is drawn: its colors that follow the palette are the palette's now. */
export function drawnSection(section: ShopSection, palette: Palette): ShopSection {
  const spec = SECTION_SPECS[section.type];
  return {
    ...section, settings: drawnValues(spec.fields, section.settings, palette), items: section.items.map((item) => drawnValues(fieldsOf(spec.items, item), item, palette)),
    ...(section.style && { style: drawnValues(SECTION_DESIGN_FIELDS, section.style, palette) }),
  };
}

/** The published content as it is drawn, every page of it. Nothing outside sections has colors that can follow the palette. */
export function drawnContent(content: ShopContent, palette: Palette): ShopContent {
  const drawn = (sections: ShopSection[]) => sections.map((s) => drawnSection(s, palette));
  return {
    ...content, sections: drawn(content.sections),
    ...(content.pageSections && { pageSections: Object.fromEntries(Object.entries(content.pageSections).map(([page, sections]) => [page, drawn(sections)])) }),
    ...(content.designs && { designs: content.designs.map((design) => ({ ...design, sections: drawn(design.sections) })) }),
    ...(content.customPages && { customPages: content.customPages.map((page) => ({ ...page, sections: drawn(page.sections) })) }),
  };
}

// ---------------------------------------------------------------------------
// Reading content for pages

/** Every media library id the content and theme name (the public media route serves only these). */
export function contentMediaIds(theme: ShopThemeSettings, content: ShopContent): string[] {
  // A hidden page is not public, so its pictures are not either; nor are those of a hidden block, or of a design that is for nothing.
  const shown: ShopContent = {
    ...content, customPages: content.customPages?.filter((page) => !page.hidden),
    designs: content.designs?.filter((d) => d.categories.length + d.products.length + d.collections.length > 0),
  };
  const refs: (string | null | undefined)[] = [theme.logo, theme.banner, theme.design?.header?.lightLogo, theme.design?.tab?.picture, content.pages.about.image, content.seo?.image, ...(shown.customPages ?? []).map((page) => page.seo.image)];
  const collect = (spec: SectionSpec, part: { settings: FieldValues; items: FieldValues[] }) => {
    for (const f of spec.fields) if (f.kind === 'image') refs.push(part.settings[f.key] as string | null);
    part.items.forEach((item, i) => { if (!isHidden(part.items, i)) for (const f of fieldsOf(spec.items, item)) if (f.kind === 'image') refs.push(item[f.key] as string | null); });
  };
  for (const section of allSections(shown)) if (!section.hidden) {
    collect(SECTION_SPECS[section.type], section);
    if (section.style?.back === 'picture') refs.push(section.style.backImage);
  }
  for (const id of SHOP_MODULE_IDS) {
    const entry = content.modules?.[id];
    if (entry?.on) collect(MODULE_SPECS[id], entry);
  }
  return [...new Set([...refs.map((r) => mediaIdOf(r ?? null)), ...menuMediaIds(shownLinks(content.menu, content.customPages))].filter((id): id is string => !!id))];
}

/** Whether the shop has an About, Contact or FAQ page to link to. */
export function pagesOn(content: ShopContent): Record<'about' | 'contact' | 'faq', boolean> {
  const c = content.footer.contact;
  return {
    about: !!content.pages.about.body,
    contact: !!content.pages.contact.body || !!(c.phone || c.email || c.address || c.hours),
    faq: content.pages.faq.items.length > 0,
  };
}

export interface PickableProduct { id: string; name: string; categoryId: string | null; variants: Array<{ priceMinor: number }> }

/** The products a product section shows, from the shop's products in catalogue order. `newest`: their ids, the latest added first. */
export function pickProducts<P extends PickableProduct>(products: P[], settings: FieldValues, categoryIds: (id: string) => Set<string> | null, newest: readonly string[] = []): P[] {
  const limit = typeof settings.limit === 'number' ? settings.limit : 8;
  let list = products;
  if (typeof settings.category === 'string') {
    const ids = categoryIds(settings.category);
    list = ids ? products.filter((p) => p.categoryId && ids.has(p.categoryId)) : [];
  }
  const low = (p: P) => Math.min(...p.variants.map((v) => v.priceMinor));
  if (settings.sort === 'price_asc') list = [...list].sort((a, b) => low(a) - low(b));
  else if (settings.sort === 'price_desc') list = [...list].sort((a, b) => low(b) - low(a));
  else if (settings.sort === 'name') list = [...list].sort((a, b) => a.name.localeCompare(b.name));
  else if (settings.sort === 'newest') {
    const place = new Map(newest.map((id, i) => [id, i]));
    const at = (p: P) => place.get(p.id) ?? newest.length;
    list = [...list].sort((a, b) => at(a) - at(b));
  }
  return list.slice(0, limit);
}

/** The products of a collection, in the collection's order (ids), limited. Ids outside `products` are skipped. */
export function pickCollectionProducts<P extends { id: string }>(products: P[], productIds: string[], limit: number): P[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  return productIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])).slice(0, limit);
}

/** A category and its sub-categories, from (id, parentId) rows. */
export function categoryTree(rows: Array<{ id: string; parentId: string | null }>): (id: string) => Set<string> | null {
  return (id) => {
    if (!rows.some((r) => r.id === id)) return null;
    return new Set([id, ...rows.filter((r) => r.parentId === id).map((r) => r.id)]);
  };
}
