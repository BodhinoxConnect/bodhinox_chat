/**
 * The blank section: one to six columns of blocks (heading, text, picture, button, product, video, icon, WhatsApp button, line, and
 * those of shop-blocks-more.tsx), each with its own place, its own place on phones and its own design (design.ts). Same rules as
 * shop-sections.tsx. "Phone" is below the width where the shop's header folds its menu (@3xl), like everywhere in the builder.
 */
import type { CSSProperties } from 'react';
import { ArrowRight, MessageCircle, Play, ShoppingBag, Star, type LucideIcon } from 'lucide-react';
import { BLOCK_SPLITS, youtubeId, type BlockKind, type BlockSplit, type FieldValues, type TrustIcon } from '@/lib/commerce/shop-sections';
import { both, boxOf, join, lettersOf, pick, placeOf, widthOf, type Vars } from './design';
import { colorCssVars, paintedColors, readableOn } from '@/lib/commerce/shop-templates';
import { cardLabels, ProductCard } from './product-card';
import { RichText } from './rich-text';
import { behind, Button, buttonTone, Empty, Img, itemAttr, MoreLink, num, Picture, rows, standingOn, str, textOr, type Row, type SectionContext, type SectionProps } from './section-kit';
import { CountdownBlock, FoldBlock, hasSocial, isOver, LabelBlock, ListBlock, ProductsBlock, productsOf, QuoteBlock, SocialBlock, TONE } from './shop-blocks-more';
import { ShopLink } from './shop-link';
import { TRUST_ICON } from './trust-icons';
import css from './shop.module.css';

const COLUMNS: Record<BlockSplit, string> = {
  one: '', two: '@3xl:grid-cols-2', two_left: '@3xl:grid-cols-[2fr_1fr]', two_right: '@3xl:grid-cols-[1fr_2fr]', three: '@3xl:grid-cols-3', four: '@2xl:grid-cols-2 @3xl:grid-cols-4',
  bit_left: '@3xl:grid-cols-[3fr_2fr]', bit_right: '@3xl:grid-cols-[2fr_3fr]', most_left: '@3xl:grid-cols-[3fr_1fr]', most_right: '@3xl:grid-cols-[1fr_3fr]', middle: '@3xl:grid-cols-[1fr_2fr_1fr]',
  five: '@2xl:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-5', six: '@2xl:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-6',
};
/** "Side by side" on phones: the columns stay next to each other at every width. */
const SIDE: Record<BlockSplit, string> = {
  one: '', two: 'grid-cols-2', two_left: 'grid-cols-[2fr_1fr]', two_right: 'grid-cols-[1fr_2fr]', three: 'grid-cols-3', four: 'grid-cols-2 @3xl:grid-cols-4',
  bit_left: 'grid-cols-[3fr_2fr]', bit_right: 'grid-cols-[2fr_3fr]', most_left: 'grid-cols-[3fr_1fr]', most_right: 'grid-cols-[1fr_3fr]', middle: 'grid-cols-[1fr_2fr_1fr]',
  five: 'grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-5', six: 'grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-6',
};
const GAP: Record<string, string> = { none: 'gap-0', small: 'gap-3', normal: 'gap-5 @3xl:gap-8', large: 'gap-8 @3xl:gap-14' };
const VALIGN: Record<string, string> = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' };
const BOX: Record<string, string> = { none: '', card: 'rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 text-[var(--shop-text)] ring-1 ring-black/5', outline: 'rounded-[var(--shop-radius)] border border-current/20 p-5' };
export const HEIGHT: Record<string, string> = {
  auto: '', small: 'min-h-[220px] @3xl:min-h-[300px]', medium: 'min-h-[340px] @3xl:min-h-[460px]', large: 'min-h-[460px] @3xl:min-h-[620px]', screen: 'min-h-[min(calc(100svh-8rem),860px)]',
};
const ALIGN: Record<string, string> = { left: 'items-start text-left', center: 'items-center text-center', right: 'items-end text-right' };
const WIDE_ALIGN: Record<string, string> = { left: '@3xl:items-start @3xl:text-left', center: '@3xl:items-center @3xl:text-center', right: '@3xl:items-end @3xl:text-right' };
/** A heading's size on phones when the owner did not choose one, and what every size is. */
const PHONE_SIZE: Record<string, string> = { small: 'text-lg', medium: 'text-xl', large: 'text-3xl', huge: 'text-4xl' };
const WIDE_SIZE: Record<string, string> = { small: '@3xl:text-xl', medium: '@3xl:text-2xl', large: '@3xl:text-4xl', huge: '@3xl:text-6xl' };
const TEXT_SIZE: Record<string, string> = { normal: '', small: 'text-sm', large: 'text-lg @3xl:text-xl' };
const SHAPE: Record<string, string> = { auto: 'h-auto', square: 'aspect-square', portrait: 'aspect-[3/4]', wide: 'aspect-[16/9]', round: 'aspect-square !rounded-full' };
const SHOWN: Record<string, { shop: string; preview: string }> = {
  all: { shop: '', preview: '' }, phone: { shop: '@3xl:hidden', preview: '@3xl:opacity-35' }, desktop: { shop: 'max-@3xl:hidden', preview: 'max-@3xl:opacity-35' },
};
/** Product cards drawn on the shop's surface color; over a picture their words keep the shop's text color. */
const SURFACE_CARDS: ReadonlySet<string> = new Set(['bordered', 'row']);
/** A button of a chosen size. "--pad-x" is the room at its sides, which the block's own room inside comes on top of. */
const BUTTON_SIZE: Record<string, string> = { normal: 'min-h-12 px-6 [--pad-x:1.5rem]', small: 'min-h-11 px-4 text-sm [--pad-x:1rem]', large: 'min-h-14 px-9 text-lg [--pad-x:2.25rem]' };
const BUTTON_ICON: Record<string, LucideIcon | undefined> = { arrow: ArrowRight, bag: ShoppingBag, star: Star };

const kindOf = (item: FieldValues) => pick(item, 'kind', 'heading') as BlockKind;
/** A heading that can be the page's h1: written, and there at every width. */
export const isMainHeading = (item: FieldValues) => kindOf(item) === 'heading' && !!str(item, 'text') && pick(item, 'show', 'all') === 'all';

/** Whether a block has something to show on the shop. */
function filled(item: FieldValues, ctx: SectionContext): boolean {
  switch (kindOf(item)) {
    case 'heading': case 'text': return !!str(item, 'text');
    case 'image': return !!ctx.image(str(item, 'image'));
    case 'button': return !!str(item, 'buttonLabel');
    case 'product': return ctx.products.some((p) => p.id === str(item, 'product'));
    case 'video': return !!str(item, 'video');
    case 'chat': return !!ctx.whatsappPhone;
    case 'list': return !!str(item, 'points');
    case 'fold': return !!str(item, 'question') && !!str(item, 'answer');
    case 'quote': return !!str(item, 'quote');
    case 'label': return !!str(item, 'text');
    case 'countdown': { const endsAt = str(item, 'endsAt'); return !!endsAt && !isOver(endsAt); }
    case 'products': return productsOf(item, ctx).length > 0;
    case 'social': return hasSocial(ctx);
    default: return true;
  }
}

const surfaceText = (ctx: SectionContext) => (SURFACE_CARDS.has(ctx.theme.layout.card) ? 'text-[var(--shop-text)]' : '');

function Block({ item, ctx, main }: { item: FieldValues; ctx: SectionContext; main: boolean }) {
  const { colors } = ctx.theme;
  switch (kindOf(item)) {
    case 'heading': {
      const size = pick(item, 'size', 'large');
      const phone = pick(item, 'phoneSize', 'same');
      const Tag = main ? 'h1' : 'h2';
      const look = both(boxOf(item, colors, behind(ctx)), lettersOf(item), widthOf(item));
      return <Tag data-field="text" style={look?.style} className={join(`max-w-full font-semibold leading-tight ${PHONE_SIZE[phone === 'same' ? size : phone]} ${WIDE_SIZE[size]} ${css.heading}`, look?.className)}>{textOr(str(item, 'text'), ctx, 'heading')}</Tag>;
    }
    case 'text': {
      const words = textOr(str(item, 'text'), ctx, 'text')!, size = TEXT_SIZE[pick(item, 'textSize', 'normal')];
      const width = widthOf(item), look = both(boxOf(item, colors, behind(ctx)), lettersOf(item), width);
      if (!look) return <RichText text={words} base={ctx.base} className={`max-w-prose opacity-80 ${size}`} />;
      // A chosen color is drawn as it was chosen, not paler.
      return (
        <div style={look.style} className={join('max-w-full', size, look.className)}>
          <RichText text={words} base={ctx.base} className={join(!width && 'max-w-prose', !str(item, 'textColor') && !str(item, 'fill') && 'opacity-80')} />
        </div>
      );
    }
    case 'image': {
      const shape = pick(item, 'shape', 'auto');
      const src = ctx.image(str(item, 'image'));
      const x = num(item, 'focusX', 50), y = num(item, 'focusY', 50);
      const look = both(boxOf(item), x !== 50 || y !== 50 ? { className: '', style: { objectPosition: `${x}% ${y}%` } } : undefined);
      const caption = str(item, 'caption');
      const Box = caption ? 'figure' : 'div';
      return (
        <Box className="max-w-full" style={{ width: `${num(item, 'width', 100)}%` }}>
          <ShopLink link={str(item, 'link')} base={ctx.base} className="block">
            <Picture src={src} preview={ctx.preview} alt={str(item, 'alt') ?? ''} sizes="(min-width: 768px) 50vw, 100vw" style={look?.style}
              className={join(`w-full rounded-[var(--shop-radius)] ${!src && shape === 'auto' ? 'aspect-[4/3]' : SHAPE[shape]}`, look?.className)} />
          </ShopLink>
          {caption && <Caption item={item}>{caption}</Caption>}
        </Box>
      );
    }
    case 'button': {
      const label = textOr(str(item, 'buttonLabel'), ctx, 'buttonLabel')!;
      const tone = pick(item, 'tone', 'filled');
      const link = str(item, 'buttonLink') ?? '/all';
      const look = boxOf(item, undefined, behind(ctx)), size = pick(item, 'buttonSize', 'normal'), wide = pick(item, 'buttonWide', 'auto') === 'full';
      const Icon = BUTTON_ICON[pick(item, 'buttonIcon', 'none')];
      if (look || size !== 'normal' || wide || Icon) {
        const plain = tone === 'plain' && !str(item, 'fill') && !num(item, 'border', 0);
        return (
          <ShopLink link={link} base={ctx.base} className={`max-w-full rounded-[var(--shop-button-radius)] ${wide ? 'block w-full' : 'inline-flex'}`}>
            <span style={look?.style} className={join('inline-flex max-w-full items-center justify-center gap-2 text-center font-semibold', BUTTON_SIZE[size], wide ? 'w-full' : '[--grow:1.05]',
              plain ? '!px-0 underline decoration-1 underline-offset-4' : 'rounded-[var(--shop-button-radius)]', tone !== 'plain' && buttonTone(TONE[tone as keyof typeof TONE]), look?.className)}>
              {Icon && Icon !== ArrowRight && <Icon className="size-[1.2em] shrink-0" aria-hidden />}
              <span data-field="buttonLabel" className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
              {(Icon === ArrowRight || (tone === 'plain' && !Icon)) && <ArrowRight className="size-[1.1em] shrink-0" aria-hidden />}
            </span>
          </ShopLink>
        );
      }
      return tone === 'plain' ? <MoreLink link={link} base={ctx.base} label={label} field="buttonLabel" /> : <Button link={link} base={ctx.base} label={label} field="buttonLabel" tone={TONE[tone as keyof typeof TONE]} />;
    }
    case 'product': {
      const product = ctx.products.find((p) => p.id === str(item, 'product')) ?? null;
      const look = boxOf(item, colors, behind(ctx));
      return product
        ? <div style={look?.style} className={join(`w-full text-left ${surfaceText(ctx)}`, str(item, 'corners') && css.clipped, look?.className)}><ProductCard handle={ctx.handle} product={product} currency={ctx.currency} layout={ctx.theme.layout} locale={ctx.locale} labels={cardLabels(ctx.t)} /></div>
        : <Picture src={null} preview style={look?.style} className={join('aspect-square w-full rounded-[var(--shop-radius)]', look?.className)} />;
    }
    case 'video': return <VideoBlock item={item} ctx={ctx} />;
    case 'icon': {
      const Icon = TRUST_ICON[pick(item, 'icon', 'truck') as TrustIcon];
      const words = str(item, 'text'), px = num(item, 'iconPx', 0);
      const look = boxOf(item, colors, behind(ctx));
      return (
        <div style={look?.style} className={join('inline-flex items-center gap-3', (look || px > 0) && 'max-w-full [overflow-wrap:anywhere]', look?.className)}>
          {/* In a column narrower than the icon, the icon gives way. */}
          <Icon style={px > 0 ? { width: px, height: 'auto', maxWidth: words ? '60%' : '100%' } : undefined} className={`size-7 shrink-0 ${str(item, 'textColor') ? 'text-[var(--mark)]' : 'text-[var(--shop-primary)]'}`} aria-hidden />
          {words && <span data-field="text" className="font-medium">{words}</span>}
        </div>
      );
    }
    case 'chat': {
      const message = str(item, 'message');
      const own = boxOf(item, undefined, behind(ctx));
      const look = own ? join('inline-flex min-h-12 max-w-full items-center gap-2 rounded-[var(--shop-button-radius)] bg-[#25d366] px-6 font-semibold text-black [--grow:1.05] [--pad-x:1.5rem]', own.className)
        : 'inline-flex h-12 items-center gap-2 rounded-[var(--shop-button-radius)] bg-[#25d366] px-6 font-semibold text-black';
      const inside = <><MessageCircle className="size-5" aria-hidden /><span data-field="buttonLabel">{str(item, 'buttonLabel') ?? ctx.t('chatOnWhatsApp')}</span></>;
      return ctx.whatsappPhone
        ? <a href={`https://wa.me/${ctx.whatsappPhone}${message ? `?text=${encodeURIComponent(message)}` : ''}`} target="_blank" rel="noopener noreferrer" style={own?.style} className={look}>{inside}</a>
        : <span style={own?.style} className={look}>{inside}</span>;
    }
    case 'line': {
      const tall = num(item, 'tall', 0), thick = num(item, 'thick', 1), borderColor = str(item, 'textColor'), width = widthOf(item);
      if (pick(item, 'look', 'line') === 'space') return tall > 0 ? <div aria-hidden className={`w-full ${css.tall}`} style={{ '--tall': `${tall}px` } as Vars} /> : <div aria-hidden className="h-6 w-full @3xl:h-10" />;
      // A line has no place of its own to choose, so a shorter one is in the middle.
      return <hr className="w-full border-t border-current/15" style={thick > 1 || borderColor || width ? { ...(thick > 1 && { borderTopWidth: thick }), ...(borderColor && { borderColor }), ...(width && { ...width.style, marginInline: 'auto' }) } : undefined} />;
    }
    case 'list': return <ListBlock item={item} ctx={ctx} />;
    case 'fold': return <FoldBlock item={item} ctx={ctx} />;
    case 'quote': return <QuoteBlock item={item} ctx={ctx} />;
    case 'label': return <LabelBlock item={item} ctx={ctx} />;
    case 'countdown': return <CountdownBlock item={item} ctx={ctx} />;
    case 'products': return <ProductsBlock item={item} ctx={ctx} textClass={surfaceText(ctx)} />;
    case 'social': return <SocialBlock item={item} ctx={ctx} />;
  }
}

/** The line of words under a picture. */
function Caption({ item, children }: { item: FieldValues; children: string }) {
  const color = str(item, 'textColor');
  return <figcaption data-field="caption" style={color ? { color } : undefined} className={`mt-2 text-sm [overflow-wrap:anywhere] ${color ? '' : 'opacity-80'}`}>{children}</figcaption>;
}

/** A YouTube video is a poster that opens it there; a video file plays here (the shop loads no outside player). */
function VideoBlock({ item, ctx }: { item: FieldValues; ctx: SectionContext }) {
  const url = str(item, 'video');
  const caption = str(item, 'caption');
  const id = url && youtubeId(url);
  // The picture has the design; on one that opens YouTube the sign to play moves with it.
  const moves = boxOf({ hover: item.hover }), look = boxOf({ ...item, hover: null }), file = boxOf(item);
  const color = str(item, 'textColor');
  const shape = 'aspect-video w-full rounded-[var(--shop-radius)]';
  const play = <span className="absolute inset-0 grid place-items-center"><span className="grid size-14 place-items-center rounded-full bg-black/70 text-white"><Play className="size-6 fill-current" aria-hidden /></span></span>;
  return (
    <figure className="flex w-full flex-col gap-2" style={widthOf(item)?.style}>
      {!url ? <span className={join('relative block', moves?.className)}><Picture src={null} preview className={join(shape, look?.className)} style={look?.style} />{play}</span>
        : id ? (
          <a href={`https://www.youtube.com/watch?v=${id}`} target="_blank" rel="noopener noreferrer" aria-label={caption ?? ctx.t('playOnYouTube')} className={join('relative block', moves?.className)}>
            <Img src={`https://i.ytimg.com/vi/${id}/hqdefault.jpg`} className={join(`${shape} object-cover`, look?.className)} style={look?.style} />{play}
          </a>
        ) : <video src={url} controls preload="metadata" playsInline className={join(`${shape} bg-black`, file?.className)} style={file?.style} />}
      {caption && <figcaption data-field="caption" style={color ? { color } : undefined} className={color ? 'text-sm' : 'text-sm opacity-70'}>{caption}</figcaption>}
    </figure>
  );
}

/** Blocks with marks, stars or prices in the shop's colors. */
const PAINTED: ReadonlySet<BlockKind> = new Set(['list', 'quote', 'products']);

export function Blocks({ s, ctx, first }: SectionProps) {
  const { settings } = s;
  const all = rows(s, ctx, (item) => filled(item, ctx), 0);
  const split = pick(settings, 'split', 'one') as BlockSplit;
  const count = BLOCK_SPLITS[split].length;
  const image = ctx.image(str(settings, 'image'));
  if (!all.length && !image && !ctx.preview) return null;
  const columns = Array.from({ length: count }, (_, c): Row[] => all.filter(({ item }) => Math.min(num(item, 'col', 1), count) - 1 === c));
  // On the shop a column whose blocks are all still empty (a picture not chosen yet) leaves its room to the others. One without any blocks is space left on purpose.
  const kept = columns.map((column, c) => ({ column, c })).filter(({ column, c }) => ctx.preview || column.length || !s.items.some((item) => Math.min(num(item, 'col', 1), count) - 1 === c));
  const grid: BlockSplit = kept.length === count ? split : (['one', 'one', 'two', 'three', 'four', 'five'] as const)[kept.length];
  const phone = pick(settings, 'phone', 'stack');
  const main = first ? all.find(({ item }) => isMainHeading(item))?.item : undefined;
  // What the newer blocks draw in the shop's colors has to be seen on the section's own picture too.
  const words = s.style?.textColor ?? null, pictured = words && readableOn(words) === '#ffffff' ? '#ededed' : '#1c1c1c', box = pick(settings, 'box', 'none');
  const onPicture = image && box === 'none'
    ? colorCssVars(paintedColors(ctx.theme.colors, [pictured], words ?? '#ffffff')) as CSSProperties : undefined;
  // A see-through block lies on its column's card, on the section's own picture, or on the section.
  const { background, surface } = ctx.on ?? ctx.theme.colors;
  const inside = standingOn(ctx, { background: box === 'card' ? surface : image ? pictured : background, surface });
  const body = (
    <div className={`grid w-full ${GAP[pick(settings, 'gap', 'normal')]} ${phone === 'side' ? SIDE[grid] : COLUMNS[grid]}`}>
      {kept.map(({ column, c }) => (
        <div key={c} data-col={c + 1} style={phone === 'reverse' ? { order: count - c } : undefined}
          className={`flex min-w-0 flex-col gap-4 ${VALIGN[pick(settings, 'valign', 'top')]} ${phone === 'reverse' ? '@3xl:!order-none' : ''} ${column.length || ctx.preview ? BOX[pick(settings, 'box', 'none')] : 'max-@3xl:hidden'}`}>
          {column.map(({ item, index }, i) => {
            const align = pick(item, 'align', 'left');
            const onPhone = pick(item, 'phoneAlign', 'same');
            const place = placeOf(item);
            return (
              <div key={i} {...itemAttr(index)} {...place.attributes} style={onPicture && PAINTED.has(kindOf(item)) ? { ...onPicture, ...place.attributes?.style } : place.attributes?.style} className={join(`flex w-full flex-col ${ALIGN[onPhone === 'same' ? align : onPhone]} ${onPhone === 'same' ? '' : WIDE_ALIGN[align]} ${SHOWN[pick(item, 'show', 'all')][ctx.preview ? 'preview' : 'shop']}`,
                place.className, kindOf(item) === 'countdown' && !ctx.preview && css.vanish)}>
                <Block item={item} ctx={inside} main={item === main} />
              </div>
            );
          })}
          {!column.length && ctx.preview && <div className="grid min-h-24 flex-1 place-items-center rounded-[var(--shop-radius)] border border-dashed border-current/30 p-4 text-center text-sm opacity-70">{ctx.t('emptyColumn')}</div>}
        </div>
      ))}
    </div>
  );
  const height = HEIGHT[pick(settings, 'height', 'auto')];
  if (!image) return height ? <section className={`grid items-center ${height}`}>{body}</section> : <section>{all.length || ctx.preview ? body : <Empty ctx={ctx} />}</section>;
  return (
    // Blocks that come into view look for what scrolls around them: a box that only cuts off must not count as that.
    <section className={join(`relative isolate grid items-center overflow-hidden rounded-[var(--shop-radius)] text-white ${height} ${css.round}`, all.some(({ item }) => pick(item, 'enter', 'none') !== 'none') && css.clipped)}>
      <Img src={image} eager={first} className="absolute inset-0 -z-10 size-full object-cover" />
      <div aria-hidden className="absolute inset-0 -z-10 bg-black" style={{ opacity: num(settings, 'overlay', 40) / 100 }} />
      <div className={`p-6 @3xl:p-10 ${css.inset}`}>{body}</div>
    </section>
  );
}
