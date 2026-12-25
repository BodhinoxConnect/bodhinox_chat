/**
 * One color of the shop's design as it is stored, and how it becomes one that can be drawn. Three forms, nothing else:
 * '#rrggbb'; '#rrggbbaa', which is see-through; and '@primary' (or another color of the palette, '@primary80' see-through), which follows
 * the palette. Links are resolved once, before anything is drawn, so whatever draws the shop only meets the first two. Pure, client-safe
 * and without imports.
 */

/** The shop's five colors, in the order they are shown. */
export const PALETTE_KEYS = ['primary', 'accent', 'background', 'surface', 'text'] as const;
export type PaletteKey = (typeof PALETTE_KEYS)[number];
export type Palette = Record<PaletteKey, string>;

const PLAIN = /^#[0-9a-f]{6}$/;
const VALUE = new RegExp(`^(#[0-9a-f]{6}|@(?:${PALETTE_KEYS.join('|')}))([0-9a-f]{2})?$`);

/** A '#rrggbb' color in small letters, or null for anything else: the palette itself, and where see-through makes no sense. */
export function plainColor(value: unknown): string | null {
  const color = typeof value === 'string' ? value.toLowerCase() : '';
  return PLAIN.test(color) ? color : null;
}

/** Any of the three forms in small letters, or null for anything else. One that is not see-through at all loses its 'ff'. */
export function colorValue(value: unknown): string | null {
  const [, base, alpha = 'ff'] = (typeof value === 'string' && VALUE.exec(value.toLowerCase())) || [];
  return base ? base + (alpha === 'ff' ? '' : alpha) : null;
}

/** The parts of a stored color: what it is without its opacity, the palette color it follows, and its opacity in percent. */
export function colorParts(value: string): { base: string; key: PaletteKey | null; opacity: number } {
  const [, base = '#000000', alpha = 'ff'] = VALUE.exec(value) ?? [];
  return { base, key: base.startsWith('@') ? base.slice(1) as PaletteKey : null, opacity: Math.round(parseInt(alpha, 16) / 2.55) };
}

/** A '#rrggbb' color or a palette word with `opacity` percent. */
export const withOpacity = (base: string, opacity: number): string =>
  (opacity >= 100 ? base : base + Math.round(Math.max(0, opacity) * 2.55).toString(16).padStart(2, '0'));

/** A stored color as it is drawn now: '#rrggbb' or '#rrggbbaa'. */
export const resolveColor = (value: string, palette: Palette): string => {
  const { key, base } = colorParts(value);
  return key ? palette[key] + value.slice(base.length) : value;
};

export const isSeeThrough = (color: string): boolean => color.length > 7;

/** `a` with `share` (0 to 1) of `b` mixed in, both '#rrggbb'. */
export const mix = (a: string, b: string, share: number): string =>
  `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - share) + parseInt(b.slice(i, i + 2), 16) * share).toString(16).padStart(2, '0')).join('')}`;

/** `color` as it looks on `under` ('#rrggbb'); one that is not see-through is itself. */
export const solidOn = (color: string, under: string): string => (isSeeThrough(color) ? mix(under, color, parseInt(color.slice(7, 9), 16) / 255) : color);
