/**
 * The shop's own design as CSS variables on its frame; shop-frame.module.css and shop.module.css read them, and fall back to the theme's
 * look for each one that is missing. Nothing is given back for what is not set. Only checked numbers, #rrggbb and #rrggbbaa
 * colors and fixed options (shop-design.ts) come in.
 */
import { isSeeThrough, solidOn } from './shop-color-value';
import { HEADING_LEVELS, type ButtonDesign, type OverDesign, type ShopDesign, type TextLevel } from './shop-design';
import { colorCssVars, contrastRatio, paintedColors, readableOn, type ShopColors } from './shop-templates';

type CssVars = Record<string, string>;

const SPACING = { tight: '-0.03em', normal: 'normal', wide: '0.06em', wider: '0.16em' };
const LEADING = { tight: '1.05', normal: '1.25', loose: '1.5' };
/** Long texts take less of both than headings do. */
const BODY_SPACING = { tight: '-0.01em', normal: 'normal', wide: '0.03em', wider: '0.07em' };
const BODY_LEADING = { tight: '1.35', normal: '1.55', loose: '1.9' };
/** The size each kind of heading has without a design, on wide screens. */
const USUAL: Record<Exclude<TextLevel, 'body'>, number> = { banner: 48, title: 30, section: 24, small: 18 };

/** The picture in a wide panel of the menu, width / height. */
const SHAPES = { square: '1', tall: '3 / 4', wide: '16 / 9' };

export const SHADOWS = { none: '0 0 #0000', soft: '0 2px 12px rgb(0 0 0 / 0.1)', medium: '0 10px 28px rgb(0 0 0 / 0.16)', strong: '0 20px 48px rgb(0 0 0 / 0.28)' };
/** Those of a button: closer, as it is small, and a hard one in the color of the words around it. */
const BUTTON_SHADOWS = { none: 'none', soft: '0 1px 4px rgb(0 0 0 / 0.16)', medium: '0 4px 12px rgb(0 0 0 / 0.22)', strong: '0 8px 22px rgb(0 0 0 / 0.34)', hard: '4px 4px 0 var(--shop-text)' };

/** `--shop-<name>-<key>` for each value that is set; a number is pixels. */
const named = (name: string, values: Record<string, string | number | undefined>): CssVars => Object.fromEntries(Object.entries(values)
  .filter(([, value]) => value !== undefined).map(([key, value]) => [`--shop-${name}-${key}`, typeof value === 'number' ? `${value}px` : value!]));

/** A color behind words and the words on it, each made for the other when only one was chosen: `usual` is what is behind them anyway. */
function pair(fill: string | undefined, text: string | undefined, usual: string, page: string) {
  return fill || text ? { fill: fill ?? usual, text: text ?? readableOn(solidOn(fill!, page)) } : {};
}

/** The words on a see-through color where it stands on `back` and not on the page. Nothing for a solid color or words the shop chose: those are the same everywhere. */
const textOn = (fill: string | undefined, text: string | undefined, back: string) => (fill && !text && isSeeThrough(fill) ? readableOn(solidOn(fill, back)) : undefined);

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
    ...(b.shadow && { [`--shop-${name}-shadow`]: BUTTON_SHADOWS[b.shadow] }),
  };
}

/**
 * What to take back of the buttons' own colors, and of those of cards without a color behind them, on a section or card of other colors, where they could not be seen or read. `initial` is as if
 * the variable was never set, so a button or a card there has the colors it always had on that background.
 */
export function buttonFit(design: ShopDesign | undefined, on: ShopColors): CssVars {
  const none = (name: string) => ({ [`--shop-${name}-fill`]: 'initial', [`--shop-${name}-text`]: 'initial', [`--shop-${name}-line`]: 'initial' });
  const { main, second, card, stars } = design ?? {};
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
    ...(unread(card?.text) && { '--shop-card-text': 'initial' }), ...(unread(card?.priceColor) && { '--shop-card-price': 'initial' }),
    // Stars are often yellow, which is pale on white: only a color that is as good as gone is taken back.
    ...(stars?.color && Math.min(contrastRatio(stars.color, on.background), contrastRatio(stars.color, on.surface)) < 1.5 && { '--shop-star': 'initial' }) };
}

/** A header's or a logo's height on phones: a tall one gets less tall. */
const low = (px: number, usual: number) => (px <= usual ? px : Math.round(usual + (px - usual) * 0.35));

/**
 * The edge of a window, a panel or the cart's summary, and the colors of all that is in it when it has a color of its own (shop-frame.module.css gives them their usual
 * names there). A button that could not be seen on it is left out, and so has that color's usual one.
 */
function overVars(name: 'window' | 'panel' | 'summary', over: OverDesign | undefined, design: ShopDesign, colors: ShopColors): CssVars {
  if (!over) return {};
  const edge = named(name, { border: over.border, line: over.borderColor, corners: over.corners, shadow: over.shadow && SHADOWS[over.shadow] });
  if (!over.fill && !over.text) return edge;
  const page = colors.background, back = solidOn(over.fill ?? colors.surface, page);
  const inside = { ...paintedColors(colors, [back], over.text ?? null), surface: back };
  const buttons = Object.entries({ ...buttonVars('main', design.main, page), ...buttonVars('second', design.second, page), ...buttonFit({ ...design, card: undefined }, inside) })
    .filter(([key, value]) => /-(fill|text|line)$/.test(key) && value !== 'initial');
  const inner = (key: string) => key.replace('--shop-', `--shop-${name}-`);
  return { ...edge, ...Object.fromEntries([...Object.entries(colorCssVars(inside)), ...buttons].map(([key, value]) => [inner(key), value])) };
}

/** `colors` are the page's: everything see-through is drawn on its background. */
export function designCssVars(design: ShopDesign | undefined, headingScale: number, colors: ShopColors): CssVars {
  if (!design) return {};
  const page = colors.background;
  const { text = {}, header = {}, card, options, circles, fields, pill, cart, icons, footer, news, find, summary, photos } = design;
  const vars: CssVars = { ...buttonVars('main', design.main, page), ...buttonVars('second', design.second, page) };
  for (const level of HEADING_LEVELS) {
    const size = text[`${level}Size`], leading = text[`${level}Leading`], spacing = text[`${level}Spacing`];
    if (size) {
      // On wide screens exactly this size; on phones the part above the usual size counts for less than half.
      const times = size / USUAL[level] / headingScale;
      vars[`--shop-${level}`] = times.toFixed(3);
      vars[`--shop-${level}-low`] = (times > 1 ? 1 + (times - 1) * 0.4 : times).toFixed(3);
    }
    if (leading) vars[`--shop-${level}-leading`] = LEADING[leading];
    if (spacing) vars[`--shop-${level}-spacing`] = SPACING[spacing];
    const font = text[`${level}Font`], letterCase = text[`${level}Case`];
    if (font) vars[`--shop-${level}-font`] = `var(--shop-font-${font})`;
    if (letterCase) vars[`--shop-${level}-case`] = letterCase === 'upper' ? 'uppercase' : 'none';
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
  if (header.logoPhone) vars['--shop-logo-low'] = `${header.logoPhone}px`;
  if (header.menuSize || header.menuCase) Object.assign(vars, named('menu', { size: header.menuSize, case: header.menuCase && (header.menuCase === 'upper' ? 'uppercase' : 'none') }));
  if (header.openSize) vars['--shop-open-size'] = `${header.openSize}px`;
  if (header.phoneRow) vars['--shop-phone-links'] = 'calc(3.25rem + 1px)';
  if (header.toolSize) vars['--shop-tool-size'] = `${header.toolSize}px`;
  Object.assign(vars, named('row', { fill: header.rowFill, text: header.rowText ?? (header.rowFill && readableOn(solidOn(header.rowFill, page))) }), named('count', pair(header.countFill, header.countText, colors.primary, page)),
    named('shot', { shape: header.shotShape && SHAPES[header.shotShape], corners: header.shotCorners }));
  if (news) Object.assign(vars, named('news', { fill: news.fill, text: news.text ?? (news.fill && readableOn(solidOn(news.fill, page))), size: news.size, case: news.letterCase && (news.letterCase === 'upper' ? 'uppercase' : 'none'), spacing: news.spacing && SPACING[news.spacing] }));
  if (footer) {
    Object.assign(vars, named('footer', { fill: footer.fill, text: footer.text ?? (footer.fill && readableOn(solidOn(footer.fill, page))), size: footer.size, small: footer.smallSize, border: footer.border,
      line: footer.borderColor ?? (footer.border ? 'color-mix(in srgb, currentColor 22%, transparent)' : undefined),
      // A large space gets smaller on phones by itself.
      pad: footer.pad && `min(${footer.pad}px, 3rem + 10cqw)` }));
  }

  if (options) {
    const chosen = pair(options.chosenFill, options.chosenText, colors.primary, page);
    Object.assign(vars,
      named('option', { ...pair(options.fill, options.text, colors.surface, page), border: options.border, line: options.borderColor, corners: options.corners, grow: options.stretch && '1' }),
      named('chosen', { ...chosen, line: options.chosenBorder ?? options.chosenFill }));
  }
  if (circles) Object.assign(vars, named('circle', { size: circles.size, corners: circles.corners, border: circles.border, line: circles.borderColor,
    // The ring around the chosen one takes 4px on each side.
    box: circles.size && Math.max(44, circles.size + 8) }));
  // Without a color of their own they are white, some of them the color of a card.
  if (fields) Object.assign(vars, named('field', { ...pair(fields.fill, fields.text, '#ffffff', page), border: fields.border, line: fields.borderColor, corners: fields.corners }));
  if (pill) Object.assign(vars, named('pill', { ...pair(pill.fill, pill.text, colors.surface, page), line: pill.borderColor, corners: pill.corners }));
  // The same things in a window, a panel or the header, or on the color of a card: the options of a card's window and the pop-up's code, the
  // filters, the search in the header, the fields of the cart and the list under the search field.
  const inWindow = solidOn(design.window?.fill ?? colors.surface, page), inPanel = solidOn(design.panel?.fill ?? colors.surface, page), inSummary = solidOn(summary?.fill ?? colors.surface, page);
  Object.assign(vars,
    named('window', { 'option-text': textOn(options?.fill, options?.text, inWindow), 'chosen-text': textOn(options?.chosenFill, options?.chosenText, inWindow), 'pill-text': textOn(pill?.fill, pill?.text, inWindow) }),
    named('panel', { 'field-text': textOn(fields?.fill, fields?.text, inPanel) }),
    // Only the header that puts search first has the field in it, and that one has the page's color.
    named('header', { 'field-text': textOn(fields?.fill, fields?.text, solidOn(header.fill ?? page, page)) }),
    named('card', { 'field-text': textOn(fields?.fill, fields?.text, inSummary), 'pill-text': textOn(pill?.fill, pill?.text, colors.surface) }));
  Object.assign(vars, overVars('window', design.window, design, colors), overVars('panel', design.panel, design, colors),
    // An edge of its own takes the place of the faint one it has.
    overVars('summary', summary && { ...summary, ...(summary.border !== undefined && { shadow: 'none' as const }) }, design, colors),
    named('panel', { inner: design.panel?.inner }), named('find', { corners: find?.corners, case: find?.letterCase && (find.letterCase === 'upper' ? 'uppercase' : 'none') }));
  if (cart) Object.assign(vars, named('cart', { corners: cart.pictureCorners, border: cart.pictureBorder, line: cart.pictureLine, gap: cart.lineGap, font: cart.priceFont && `var(--shop-font-${cart.priceFont})` }));
  if (photos) Object.assign(vars, named('photo', { small: photos.small, between: photos.between, corners: photos.corners, border: photos.border, line: photos.border ? photos.borderColor ?? 'color-mix(in srgb, currentColor 22%, transparent)' : undefined }));
  if (design.stars?.color) vars['--shop-star'] = design.stars.color;
  if (icons?.weight) vars['--shop-icon'] = icons.weight === 'thin' ? '1.25' : '2.75';
  return vars;
}
