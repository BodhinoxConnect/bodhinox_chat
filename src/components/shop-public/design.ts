/**
 * How a section or a block looks beyond the shop's own look: its colors, edge, letters, room and effects. Every helper gives nothing
 * back while its fields are not set, so whatever was saved before they existed is drawn exactly as before. Only validated numbers, hex
 * colors (#rrggbb, or #rrggbbaa when see-through) and fixed options come in (shop-sections.ts), and what depends on the width goes through variables that shop.module.css reads.
 */
import type { CSSProperties } from 'react';
import { solidOn } from '@/lib/commerce/shop-color-value';
import type { ShopDesign } from '@/lib/commerce/shop-design';
import { buttonFit } from '@/lib/commerce/shop-design-css';
import { MORE_ROOM, type FieldValues, type SectionStyle } from '@/lib/commerce/shop-sections';
import { colorCssVars, contrastRatio, mixHex, paintedColors, readableOn, schemeColors, type ShopColors } from '@/lib/commerce/shop-templates';
import { num, str } from './section-kit';
import finer from './finer.module.css';
import css from './shop.module.css';

export type Vars = CSSProperties & { [name: `--${string}`]: string | number | undefined };
type Names = (string | false | null | undefined)[];
export const join = (...names: Names): string => names.filter(Boolean).join(' ');
export const pick = (values: FieldValues, key: string, fallback: string) => str(values, key) ?? fallback;

// ---------------------------------------------------------------------------
// Colors and edges

const CORNERS: Record<string, string> = { none: '0px', small: '6px', medium: '14px', large: '28px', round: '999px' };
const SHADOWS: Record<string, string> = { soft: '0 2px 12px rgb(0 0 0 / 0.1)', medium: '0 10px 28px rgb(0 0 0 / 0.16)', strong: '0 20px 48px rgb(0 0 0 / 0.28)' };

function edgeStyle(border: number, borderColor: string | null, shadow: string | null): Vars {
  return {
    ...(border > 0 && { borderWidth: `${border}px`, borderStyle: 'solid', borderColor: borderColor ?? 'color-mix(in srgb, currentColor 22%, transparent)' }),
    ...(!border && borderColor && { borderColor }),
    ...(shadow && SHADOWS[shadow] && { boxShadow: SHADOWS[shadow] }),
  };
}

// ---------------------------------------------------------------------------
// The layer over a picture (the fields `overlay`, `shadeColor` and `shadeLook`)

/**
 * The layer as the owner chose it, or null while it is the section's usual one, which the section draws itself. `even`: how many percent
 * of the color an even one has. `fixed`: the section had no strength to choose, so one that was chosen counts too.
 */
export function layerOf(values: FieldValues, usual: 'even' | 'below', { even = num(values, 'overlay', 40), fixed = false } = {}): { background: string } | null {
  const color = str(values, 'shadeColor'), chosen = str(values, 'shadeLook'), look = chosen && chosen !== 'auto' ? chosen : null;
  if (!color && !look && !(fixed && typeof values.overlay === 'number')) return null;
  const at = (percent: number) => `color-mix(in srgb, ${color ?? '#000000'} ${Math.round(Math.min(92, Math.max(0, percent)))}%, transparent)`;
  const way = look ?? usual;
  if (way === 'even') return { background: at(even) };
  // The weak end is never bare where words can be: at the bottom under a layer that is strong at the top, and anywhere in a section that usually has an even one.
  const end = num(values, 'overlay', 40) - 40;
  const [middle, weak] = usual === 'even' ? [even * 0.6, Math.max(end, even * 0.6)] : way === 'above' ? [even, Math.max(end, even)] : [even * 0.6, end];
  return { background: `linear-gradient(to ${way === 'above' ? 'bottom' : 'top'}, ${at(even * 1.4)}, ${at(middle)}, ${at(weak)})` };
}
/** Black for words on a layer that alone makes them readable on a dark picture, else null: the words stay white. `even` like in layerOf(). */
export const inkOver = (values: FieldValues, even = num(values, 'overlay', 40)): string | null => {
  const color = str(values, 'shadeColor'), dark = '#1c1c1c';
  return color && contrastRatio('#000000', mixHex(dark, solidOn(color, dark), Math.min(92, even) / 100)) >= 4.5 ? '#000000' : null;
};
/** How strong an even layer over a banner, a collage or a tile is, and over slides with their words in the middle: what they always had at 40. */
export const evenOf = (values: FieldValues, of: 'tile' | 'slide' = 'tile'): number => num(values, 'overlay', 40) * (of === 'slide' ? 1.5 : 1.25);

// ---------------------------------------------------------------------------
// Blocks

/**
 * A value of its own on phones: a variable and a class that only counts there (below 48rem, like .phonePx in shop.module.css). The class wins over the
 * computer's value in the style attribute and over the module's rules, so a computer is drawn as if it were not set.
 */
const ON_PHONE = {
  width: '@max-3xl:w-[var(--phone-width)]! @max-3xl:max-w-full!', above: '@max-3xl:mt-[var(--phone-above)]!', room: '@max-3xl:[--room:var(--phone-room)]!',
  corners: '@max-3xl:rounded-[var(--phone-corners)]!', text: '@max-3xl:text-[length:var(--phone-text)]!',
  share: '@max-3xl:[flex:0_1_max(min(100%,4rem),var(--share-low))]! @max-3xl:max-w-none!',
} as const;

export interface Look { className: string; style?: Vars }
const look = (names: Names, style: Vars): Look | undefined => {
  const className = join(...names), any = Object.keys(style).length > 0;
  return className || any ? { className, ...(any && { style }) } : undefined;
};
/** Several looks on one element; undefined when none of them has anything set. */
export const both = (...looks: (Look | undefined)[]): Look | undefined => look(looks.map((l) => l?.className), Object.assign({}, ...looks.map((l) => l?.style)) as Vars);

const HOVER: Record<string, string> = { lift: css.lift, grow: css.grow, fade: css.dim };

/** The shop's own corners of a block that has others than a card. */
const USUAL_CORNERS: Record<string, string> = { button: 'var(--shop-button-radius)', chat: 'var(--shop-button-radius)', label: 'var(--shop-button-radius)', social: '999px', pay: '0.375rem' };
/** A block's room inside and corners on phones, when they are not the computer's. */
function phoneBoxOf(item: FieldValues): Look | undefined {
  const pad = num(item, 'phonePad', -1), corners = str(item, 'phoneCorners');
  const radius = corners && corners !== 'same' ? CORNERS[corners] ?? USUAL_CORNERS[str(item, 'kind') ?? ''] ?? 'var(--shop-radius)' : null;
  // Without room inside on a computer, the block still needs what gives it some.
  const first = pad > 0 && !num(item, 'pad', 0);
  return look([first && css.pad, pad >= 0 && ON_PHONE.room, radius && ON_PHONE.corners], {
    ...(first && { '--pad': '0px' }), ...(pad >= 0 && { '--phone-room': `${pad}px` }), ...(radius && { '--phone-corners': radius }),
  });
}

/** More room at single sides of a block. All four are said, so those of a group around it do not count. */
function sidesOf(item: FieldValues): Look | undefined {
  const [top, right, bottom, left] = MORE_ROOM.map((key) => num(item, key, 0));
  if (!top && !right && !bottom && !left) return undefined;
  return { className: finer.sides, style: { '--in-top': `${top}px`, '--in-right': `${right}px`, '--in-bottom': `${bottom}px`, '--in-left': `${left}px`, ...(!num(item, 'pad', 0) && { '--room': '0px' }) } };
}
const ROOM = ['pad', 'phonePad', ...MORE_ROOM];
/** A block that has its room around several things, which each have its colors and edge: the one, and the other. */
export const roomOnly = (item: FieldValues): FieldValues => Object.fromEntries(ROOM.map((key) => [key, item[key] ?? null]));
export const withoutRoom = (item: FieldValues): FieldValues => ({ ...item, ...Object.fromEntries(ROOM.map((key) => [key, null])) });

/**
 * A block's colors, edge, room inside and what it does under the pointer. `colors` (the shop's own) is given for what has no shape of its
 * own: its box then takes the shop's corners, and everything drawn in it follows its color. A button or a picture keeps its own. `behind` is what
 * the block lies on, which shows in a see-through one.
 */
export function boxOf(item: FieldValues, colors?: ShopColors, behind = colors?.background ?? '#ffffff'): Look | undefined {
  const fill = str(item, 'fill'), words = str(item, 'textColor'), pad = num(item, 'pad', 0), border = num(item, 'border', 0);
  const corners = CORNERS[str(item, 'corners') ?? ''], shadow = str(item, 'shadow');
  const radius = corners ?? (colors && (fill || border || SHADOWS[shadow ?? '']) ? 'var(--shop-radius)' : undefined);
  const back = fill && solidOn(fill, behind);
  const set = look([pad > 0 && css.pad, HOVER[str(item, 'hover') ?? '']], {
    ...(back && colors && colorCssVars(paintedColors(colors, [back], words)) as Vars),
    ...(fill && { background: fill }),
    ...((words || fill) && { color: words ?? readableOn(back!) }),
    ...(words && { '--mark': words }),
    ...(pad > 0 && { '--pad': `${pad}px` }),
    ...edgeStyle(border, str(item, 'borderColor'), shadow),
    ...(radius && { borderRadius: radius }),
  });
  return both(set && { ...set, className: join(css.box, set.className) }, phoneBoxOf(item), sidesOf(item));
}

const FONTS: Record<string, string> = { heading: 'var(--shop-font-heading)', body: 'var(--shop-font-body)' };
const WEIGHTS: Record<string, number> = { light: 300, normal: 400, medium: 500, bold: 700, black: 900 };
const SPACING: Record<string, string> = { tight: '-0.03em', wide: '0.06em', wider: '0.16em' };
const LEADING: Record<string, number> = { tight: 1.05, normal: 1.45, loose: 1.9 };
const CASES: Record<string, 'uppercase' | 'none'> = { upper: 'uppercase', normal: 'none' };

/** Letters of `px` on a phone, when the owner gave no size for it: small ones as they are, large ones much smaller and never wider than a part of the screen. */
const phoneSize = (px: number): string => (px <= 20 ? `${px}px` : `min(${Math.round(20 + (px - 20) * 0.45)}px, 17cqw)`);

/** The named text sizes on phones; "normal" is that of the words around it. */
const PHONE_TEXT: Record<string, string> = { normal: '1em', small: '0.875rem', large: '1.125rem' };

/** How a block's letters look. */
export function lettersOf(item: FieldValues): Look | undefined {
  const size = num(item, 'phonePx', 0) ? undefined : PHONE_TEXT[str(item, 'phoneTextSize') ?? ''];
  const px = num(item, 'px', 0), phone = num(item, 'phonePx', 0);
  const font = FONTS[str(item, 'font') ?? ''], weight = WEIGHTS[str(item, 'weight') ?? ''], spacing = SPACING[str(item, 'spacing') ?? ''];
  const leading = LEADING[str(item, 'leading') ?? ''], textTransform = CASES[str(item, 'letterCase') ?? ''];
  return look([px > 0 && css.px, (px > 0 || phone > 0) && css.phonePx, size && ON_PHONE.text], {
    ...(size && { '--phone-text': size }),
    ...(px > 0 && { '--px': `${px}px` }), ...((px > 0 || phone > 0) && { '--phone-px': phone > 0 ? `${phone}px` : phoneSize(px) }),
    ...(font && { fontFamily: font }), ...(weight && { fontWeight: weight }), ...(spacing && { letterSpacing: spacing }),
    ...(leading && { lineHeight: leading }), ...(textTransform && { textTransform }), ...(str(item, 'breaks') === 'balance' && { textWrap: 'balance' as const }),
  });
}

/** A block's share of its column; nothing for the whole of it. */
export function widthOf(item: FieldValues): Look | undefined {
  const width = num(item, 'width', 100);
  return both(look([], width < 100 ? { width: `${width}%`, maxWidth: '100%' } : {}), phoneWidthOf(item));
}
export function phoneWidthOf(item: FieldValues): Look | undefined {
  const width = num(item, 'phoneWidth', 0);
  return look([width > 0 && ON_PHONE.width], width > 0 ? { '--phone-width': `${width}%` } : {});
}
/** The share of a row a block takes on phones, where the row stays a row. */
export function phoneShareOf(item: FieldValues): Look | undefined {
  const width = num(item, 'phoneWidth', 0);
  return look([width > 0 && ON_PHONE.share], width > 0 ? { '--share-low': `calc(${width}% - ${(100 - width) / 100} * var(--between-low))` } : {});
}

/** A block's place in its column: the extra room above it, and how it comes into view. */
export function placeOf(item: FieldValues): { className: string; attributes: { 'data-enter'?: string; style?: Vars } } {
  const above = num(item, 'above', 0), phone = num(item, 'phoneAbove', -1), enter = str(item, 'enter');
  const comes = !!enter && enter !== 'none';
  return {
    className: join(above > 0 && css.lower, phone >= 0 && ON_PHONE.above, comes && css.enter),
    attributes: { ...(comes && { 'data-enter': enter }), ...((above > 0 || phone >= 0) && { style: { ...(above > 0 && { '--above': `${above}px` }), ...(phone >= 0 && { '--phone-above': `${phone}px` }) } }) },
  };
}

// ---------------------------------------------------------------------------
// Sections

export interface SectionLook {
  style: Vars | undefined;
  /** It has a color or a picture behind it. */
  painted: boolean;
  /** The picture behind it is drawn (in the preview also while it is not chosen yet). */
  pictured: boolean;
  /** A color, blend or picture of its own, so a banner inside does not paint its own color over it. */
  backed: boolean;
  classes: string[];
  /** The colors in it: `background` is what its things lie on (a guess for a picture), `surface` that of a card there. */
  on: ShopColors;
}

/** `picture` is the address of the picture behind the section, `box` whether the section draws a box of its own that its edge should follow. */
export function sectionLook(style: SectionStyle | undefined, colors: ShopColors, { picture, preview, full, box, inside, design }: {
  picture: string | null; preview?: boolean; full: boolean; box: boolean; /** The extra room goes inside that box, which runs to the screen's edges. */ inside: boolean;
  /** The shop's own buttons: those that could not be seen on the section's colors get its colors. */ design?: ShopDesign;
}): SectionLook {
  const scheme = style?.scheme && style.scheme !== 'page' ? style.scheme : null;
  const words = style?.textColor ?? null;
  const usual = scheme ? schemeColors(colors, scheme) : colors;
  // A color that is not chosen yet is the color of a card, or the scheme's own.
  // See-through ones are mixed with the page's color, the only thing behind a section.
  const first = solidOn(style?.backColor ?? (scheme ? usual.background : colors.surface), colors.background);
  const backs = style?.back === 'color' ? [first] : style?.back === 'blend' ? [first, solidOn(style.backColor2 ?? mixHex(first, readableOn(first), 0.25), colors.background)] : null;
  const pictured = style?.back === 'picture' && (!!picture || !!preview);
  const backed = !!backs || (pictured && !!picture);
  // Dark words on a light layer over the picture.
  const onPicture = words ?? (backed && !backs ? inkOver((style ?? {}) as FieldValues) : null);
  const set = backs ? paintedColors(colors, backs, words)
    // Nobody knows the picture's colors, so what is drawn on it counts with a dark one under light words, and the other way round.
    : backed ? paintedColors(colors, [onPicture && readableOn(onPicture) === '#ffffff' ? '#ededed' : '#1c1c1c'], onPicture ?? '#ffffff')
      : words ? { ...usual, text: words, surface: contrastRatio(words, usual.surface) >= 4.5 ? usual.surface : mixHex(usual.background, words, 0.08) }
        : scheme ? usual : null;
  const painted = !!scheme || !!backs || pictured;
  const border = style?.border ?? 0, shadow = style?.shadow && style.shadow !== 'none' ? style.shadow : null;
  // "Round" on something this large would cut off the words in its corners.
  const corner = style?.corners === 'round' ? '48px' : CORNERS[style?.corners ?? ''];
  const edge = edgeStyle(border, border ? style?.borderColor ?? null : null, shadow);
  const room = !!style?.top || !!style?.bottom;
  const all: Vars = {
    ...(set && { ...colorCssVars(set), ...buttonFit(design, set) } as Vars),
    ...(words && { color: words }),
    ...(backs && backs.length > 1 && { background: `linear-gradient(${style?.angle ?? 180}deg, ${backs[0]}, ${backs[1]})` }),
    ...edge,
    // At the screen's edges a line down the side would only look cut off.
    ...(full && border > 0 && { borderWidth: `${border}px 0` }),
    ...(corner && { '--corner': corner }),
    ...(room && { '--more-top': `${style?.top ?? 0}px`, '--more-bottom': `${style?.bottom ?? 0}px` }),
  };
  const edged = Object.keys(edge).length > 0 && !painted && !(full && box);
  return {
    style: Object.keys(all).length ? all : undefined, painted, pictured, backed, on: set ?? colors,
    classes: [
      room && (inside ? css.within : css.spaced), edged && (box ? css.hug : css.boxed), corner && css.cornered, pictured && css.pictured, backed && css.backed,
      words && css.worded, style?.anchor && css.anchor,
    ].filter((name): name is string => !!name),
  };
}
