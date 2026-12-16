/**
 * The shop's own design as CSS variables on its frame; shop-frame.module.css and shop.module.css read them, and fall back to the theme's
 * look for each one that is missing. Nothing is given back for what is not set. Only checked numbers, #rrggbb and #rrggbbaa
 * colors and fixed options (shop-design.ts) come in.
 */
import { isSeeThrough, solidOn } from './shop-color-value';
import type { ButtonDesign, ShopDesign, TextLevel } from './shop-design';
import { contrastRatio, readableOn, type ShopColors } from './shop-templates';

type CssVars = Record<string, string>;

const SPACING = { tight: '-0.03em', normal: 'normal', wide: '0.06em', wider: '0.16em' };
const LEADING = { tight: '1.05', normal: '1.25', loose: '1.5' };
/** Long texts take less of both than headings do. */
const BODY_SPACING = { tight: '-0.01em', normal: 'normal', wide: '0.03em', wider: '0.07em' };
const BODY_LEADING = { tight: '1.35', normal: '1.55', loose: '1.9' };
/** The size each kind of heading has without a design, on wide screens. */
const USUAL: Record<Exclude<TextLevel, 'body'>, number> = { banner: 48, title: 30, section: 24, small: 18 };

function buttonVars(name: 'main' | 'second', b: ButtonDesign | undefined, page: string): CssVars {
  if (!b) return {};
  const text = b.text ?? (b.fill && readableOn(solidOn(b.fill, page)));
  const line = b.borderColor ?? (name === 'second' ? text : undefined);
  return {
    ...(b.fill && { [`--shop-${name}-fill`]: b.fill }), ...(text && { [`--shop-${name}-text`]: text }),
    ...(b.border !== undefined && { [`--shop-${name}-border`]: `${b.border}px` }), ...(line && { [`--shop-${name}-line`]: line }),
    ...(b.corners !== undefined && { [`--shop-${name}-corners`]: `${b.corners}px` }),
    ...(b.font && { [`--shop-${name}-font`]: `var(--shop-font-${b.font})` }),
    ...(b.letterCase && { [`--shop-${name}-case`]: b.letterCase === 'upper' ? 'uppercase' : 'none' }),
    ...(b.spacing && { [`--shop-${name}-spacing`]: SPACING[b.spacing] }),
  };
}

/**
 * What to take back of the buttons' own colors, and of those of cards without a color behind them, on a section or card of other colors, where they could not be seen or read. `initial` is as if
 * the variable was never set, so a button or a card there has the colors it always had on that background.
 */
export function buttonFit(design: ShopDesign | undefined, on: ShopColors): CssVars {
  const none = (name: string) => ({ [`--shop-${name}-fill`]: 'initial', [`--shop-${name}-text`]: 'initial', [`--shop-${name}-line`]: 'initial' });
  const { main, second, card } = design ?? {};
  const unread = (color: string | undefined) => !!color && Math.min(contrastRatio(color, on.background), contrastRatio(color, on.surface)) < 3;
  const lost = (b: ButtonDesign | undefined, under: string) => (b?.fill ? contrastRatio(b.fill, on.background) < 1.5 : !!b?.text && contrastRatio(b.text, under) < 3);
  const fit = (name: 'main' | 'second', b: ButtonDesign | undefined, under: string): CssVars => {
    if (!b?.fill || !isSeeThrough(b.fill)) return lost(b, under) ? none(name) : {};
    // What is behind a see-through button shows in it, so its words are chosen again here, or have to be read here.
    const back = solidOn(b.fill, on.background), text = readableOn(back);
    if (b.text) return contrastRatio(b.text, back) < 3 ? none(name) : {};
    return { [`--shop-${name}-text`]: text, ...(name === 'second' && !b.borderColor && { '--shop-second-line': text }) };
  };
  return { ...fit('main', main, on.primary), ...fit('second', second, on.background),
    ...(unread(card?.text) && { '--shop-card-text': 'initial' }), ...(unread(card?.priceColor) && { '--shop-card-price': 'initial' }) };
}

/** A header's or a logo's height on phones: a tall one gets less tall. */
const low = (px: number, usual: number) => (px <= usual ? px : Math.round(usual + (px - usual) * 0.35));

/** `page` is the color of the page, which everything see-through is drawn on. */
export function designCssVars(design: ShopDesign | undefined, headingScale: number, page: string): CssVars {
  if (!design) return {};
  const { text = {}, header = {}, card } = design;
  const vars: CssVars = { ...buttonVars('main', design.main, page), ...buttonVars('second', design.second, page) };
  for (const level of ['banner', 'title', 'section', 'small'] as const) {
    const size = text[`${level}Size`], leading = text[`${level}Leading`], spacing = text[`${level}Spacing`];
    if (size) {
      // On wide screens exactly this size; on phones the part above the usual size counts for less than half.
      const times = size / USUAL[level] / headingScale;
      vars[`--shop-${level}`] = times.toFixed(3);
      vars[`--shop-${level}-low`] = (times > 1 ? 1 + (times - 1) * 0.4 : times).toFixed(3);
    }
    if (leading) vars[`--shop-${level}-leading`] = LEADING[leading];
    if (spacing) vars[`--shop-${level}-spacing`] = SPACING[spacing];
  }
  if (text.bodySize) {
    vars['--shop-body'] = `${text.bodySize}px`;
    vars['--text-base'] = `${text.bodySize}px`;
    vars['--text-sm'] = `${Math.max(12, text.bodySize * 0.875)}px`;
  }
  if (text.bodyLeading) for (const name of ['--shop-body-leading', '--text-base--line-height', '--text-sm--line-height']) vars[name] = BODY_LEADING[text.bodyLeading];
  if (text.bodySpacing) vars['--shop-body-spacing'] = BODY_SPACING[text.bodySpacing];

  if (card?.text) vars['--shop-card-text'] = card.text;
  if (card?.priceColor) vars['--shop-card-price'] = card.priceColor;

  if (header.fill) vars['--shop-header-fill'] = header.fill;
  if (header.text || header.fill) vars['--shop-header-text'] = header.text ?? readableOn(solidOn(header.fill!, page));
  if (header.border !== undefined) vars['--shop-header-border'] = `${header.border}px`;
  if (header.borderColor) vars['--shop-header-line'] = header.borderColor;
  if (header.height) { vars['--shop-bar'] = `${header.height}px`; vars['--shop-bar-low'] = `${low(header.height, 56)}px`; }
  if (header.logoSize) { vars['--shop-logo'] = `${header.logoSize}px`; vars['--shop-logo-low'] = `${low(header.logoSize, 36)}px`; }
  return vars;
}
