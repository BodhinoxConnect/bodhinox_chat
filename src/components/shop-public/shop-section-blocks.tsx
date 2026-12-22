/**
 * The blank section: one to six columns of blocks (heading, text, picture, button, product, video, icon, WhatsApp button, line, and
 * those of shop-blocks-more.tsx and shop-blocks-shop.tsx), each with its own place, its own place on phones and its own design (design.ts). Same rules as
 * shop-sections.tsx. A group is a block that holds others (shop-sections.ts, "Groups of blocks"). "Phone" is below the width where the shop's header folds its menu (@3xl), like everywhere in the builder.
 */
import type { CSSProperties } from 'react';
import { ArrowRight, MessageCircle, Play, ShoppingBag, Star, type LucideIcon } from 'lucide-react';
import { BLOCK_SPLITS, blockOrder, blocksUnder, childrenOf, groupsOver, isHidden, youtubeId, type BlockKind, type BlockSplit, type FieldValues, type TrustIcon } from '@/lib/commerce/shop-sections';
import { solidOn } from '@/lib/commerce/shop-color-value';
import { buttonFit } from '@/lib/commerce/shop-design-css';
import { parseRichText } from '@/lib/commerce/shop-rich-text';
import { both, boxOf, inkOver, join, layerOf, lettersOf, phoneShareOf, phoneWidthOf, pick, placeOf, widthOf, type Vars } from './design';
import { colorCssVars, paintedColors, readableOn } from '@/lib/commerce/shop-templates';
import { cardLabels, ProductCard } from './product-card';
import { RichText } from './rich-text';
import { behind, Button, buttonTone, Empty, Film, filmRoom, fitClass, Img, itemAttr, MoreLink, NoCover, num, Picture, playerOf, rows, standingOn, str, textOr, videoFit, type Row, type SectionContext, type SectionProps } from './section-kit';
import { FormCard, type ExtraContext } from './shop-sections-new';
import { CountdownBlock, FoldBlock, hasSocial, isOver, LabelBlock, ListBlock, ProductsBlock, productsOf, QuoteBlock, SocialBlock, TabsBlock, tabsIn, TONE } from './shop-blocks-more';
import { PopupLink } from './shop-blocks-popup';
import { CopyrightBlock, DetailsBlock, detailsOf, hasSearch, HoursBlock, PayBlock, RAISED, SearchBlock } from './shop-blocks-shop';
import { focusClass } from './section-options';
import { ShopLink } from './shop-link';
import { ReviewsBlock, reviewsOf } from './shop-reviews';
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
const VALIGN: Record<string, string> = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end', baseline: 'justify-start' };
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
  all: { shop: '', preview: '' }, phone: { shop: '@3xl:hidden', preview: '@3xl:opacity-35' }, desktop: { shop: '@max-3xl:hidden', preview: '@max-3xl:opacity-35' },
};
/** Product cards drawn on the shop's surface color; over a picture their words keep the shop's text color. */
const SURFACE_CARDS: ReadonlySet<string> = new Set(['bordered', 'row']);
/** A button of a chosen size. "--pad-x" is the room at its sides, which the block's own room inside comes on top of. */
const BUTTON_SIZE: Record<string, string> = { normal: 'min-h-12 px-6 [--pad-x:1.5rem]', small: 'min-h-11 px-4 text-sm [--pad-x:1rem]', large: 'min-h-14 px-9 text-lg [--pad-x:2.25rem]' };
/** How wide the link around a button is, and the button in it; on phones their own. */
const BUTTON_WIDE: Record<string, [link: string, button: string]> = { auto: ['inline-flex', '[--grow:1.05]'], half: ['block w-1/2 min-w-fit', 'w-full'], full: ['block w-full', 'w-full'] };
const BUTTON_PHONE: Record<string, [link: string, button: string] | undefined> = { auto: ['@max-3xl:inline-flex @max-3xl:w-auto', '@max-3xl:w-auto'], full: ['@max-3xl:block @max-3xl:w-full', '@max-3xl:w-full'] };
const BUTTON_ICON: Record<string, LucideIcon | undefined> = { arrow: ArrowRight, bag: ShoppingBag, star: Star };

const kindOf = (item: FieldValues) => pick(item, 'kind', 'heading') as BlockKind;
/** A heading that can be the page's h1: written, and there at every width, like the groups it is in. Takes what `items.some()` gives. */
export const isMainHeading = (item: FieldValues, index: number, items: FieldValues[]) => kindOf(item) === 'heading' && !!str(item, 'text') && !isHidden(items, index)
  && [index, ...groupsOver(items, index)].every((i) => pick(items[i], 'show', 'all') === 'all');

/** Whether a block has something to show on the shop; a group, whether a block in it has. */
export function filled(item: FieldValues, ctx: SectionContext, items: FieldValues[]): boolean {
  switch (kindOf(item)) {
    case 'heading': case 'text': return !!str(item, 'text');
    case 'image': return !!ctx.image(str(item, 'image'));
    case 'button': return !!str(item, 'buttonLabel');
    case 'product': return ctx.products.some((p) => p.id === str(item, 'product'));
    case 'video': return !!str(item, 'video');
    case 'chat': return !!ctx.whatsappPhone;
    case 'list': case 'pay': return !!str(item, 'points');
    case 'fold': return !!str(item, 'question') && !!str(item, 'answer');
    case 'tabs': return tabsIn(item, { ...ctx, preview: false }).length > 0;
    case 'quote': return !!str(item, 'quote');
    case 'label': return !!str(item, 'text');
    // Nothing to press while there is nothing behind it.
    case 'popup': return !!str(item, 'buttonLabel') && !!(str(item, 'heading') || str(item, 'text') || ctx.image(str(item, 'image')));
    case 'countdown': { const endsAt = str(item, 'endsAt'); return !!endsAt && !isOver(endsAt); }
    case 'products': return productsOf(item, ctx).length > 0;
    case 'reviews': return !!reviewsOf(item, ctx)?.latest.length;
    case 'form': return ctx.preview ? !!str(item, 'form') : !!(ctx as ExtraContext).forms?.[str(item, 'form') ?? ''];
    case 'social': return hasSocial(ctx);
    case 'copyright': return !!ctx.shopName;
    case 'details': return Object.values(detailsOf(item, ctx)).some(Boolean);
    case 'hours': return !!ctx.contact?.hours;
    case 'group': return blocksUnder(items, items.indexOf(item)).some((i) => kindOf(items[i]) !== 'group' && !isHidden(items, i) && filled(items[i], ctx, items));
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
      const width = num(item, 'width', 100) < 100, look = both(boxOf(item, colors, behind(ctx)), lettersOf(item), widthOf(item));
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
      const Box = caption ? 'figure' : 'div', onPhone = phoneWidthOf(item);
      return (
        <Box className={join('max-w-full', onPhone?.className)} style={{ width: `${num(item, 'width', 100)}%`, ...onPhone?.style }}>
          <ShopLink link={str(item, 'link')} base={ctx.base} className="block">
            <Picture src={src} preview={ctx.preview} alt={str(item, 'alt') ?? ''} sizes="(min-width: 768px) 50vw, 100vw" style={look?.style}
              className={join(`w-full rounded-[var(--shop-radius)] ${!src && shape === 'auto' ? 'aspect-[4/3]' : SHAPE[shape]}`, src && str(item, 'fit') === 'whole' && 'object-contain!', look?.className)} />
          </ShopLink>
          {caption && <Caption item={item}>{caption}</Caption>}
        </Box>
      );
    }
    case 'button': {
      const label = textOr(str(item, 'buttonLabel'), ctx, 'buttonLabel')!;
      const tone = pick(item, 'tone', 'filled');
      const link = str(item, 'buttonLink') ?? '/all';
      const look = boxOf(item, undefined, behind(ctx)), size = pick(item, 'buttonSize', 'normal'), wide = pick(item, 'buttonWide', 'auto'), onPhone = BUTTON_PHONE[pick(item, 'buttonPhone', 'same')];
      const Icon = BUTTON_ICON[pick(item, 'buttonIcon', 'none')];
      if (look || size !== 'normal' || wide !== 'auto' || onPhone || Icon) {
        const plain = tone === 'plain' && !str(item, 'fill') && !num(item, 'border', 0);
        return (
          <ShopLink link={link} base={ctx.base} className={join(`max-w-full rounded-[var(--shop-button-radius)] ${BUTTON_WIDE[wide][0]}`, onPhone?.[0])}>
            <span style={look?.style} className={join('inline-flex max-w-full items-center justify-center gap-2 text-center font-semibold', BUTTON_SIZE[size], BUTTON_WIDE[wide][1], onPhone?.[1],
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
        ? <div style={look?.style} className={join(`w-full text-left ${surfaceText(ctx)}`, str(item, 'corners') && css.clipped, str(item, 'phoneCorners') && '@max-3xl:overflow-clip', look?.className)}><ProductCard handle={ctx.handle} product={product} currency={ctx.currency} layout={ctx.theme.layout} locale={ctx.locale} labels={cardLabels(ctx.t)} /></div>
        : <Picture src={null} preview style={look?.style} className={join('aspect-square w-full rounded-[var(--shop-radius)]', look?.className)} />;
    }
    case 'video': return <VideoBlock item={item} ctx={ctx} />;
    case 'icon': {
      const Icon = TRUST_ICON[pick(item, 'icon', 'truck') as TrustIcon];
      const words = str(item, 'text'), px = num(item, 'iconPx', 0), own = ctx.image(str(item, 'image'));
      const size = px > 0 ? { width: px, height: 'auto', maxWidth: words ? '60%' : '100%' } : undefined;
      const look = boxOf(item, colors, behind(ctx));
      return (
        <div style={look?.style} className={join('inline-flex items-center gap-3', (look || px > 0) && 'max-w-full [overflow-wrap:anywhere]', look?.className)}>
          {/* In a column narrower than the icon, the icon gives way. */}
          {own ? <Img src={own} alt={str(item, 'alt') ?? ''} sizes={`${px || 48}px`} style={size} className="size-12 shrink-0 object-contain" /> : <Icon style={size} className={`size-7 shrink-0 ${str(item, 'textColor') ? 'text-[var(--mark)]' : 'text-[var(--shop-primary)]'}`} aria-hidden />}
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
      const low = num(item, 'phoneTall', 0);
      if (low > 0 && pick(item, 'look', 'line') === 'space') return <div aria-hidden className={join('w-full @max-3xl:h-[var(--phone-tall)]!', tall > 0 ? css.tall : 'h-10')} style={{ '--phone-tall': `${low}px`, ...(tall > 0 && { '--tall': `${tall}px` }) } as Vars} />;
      if (pick(item, 'look', 'line') === 'space') return tall > 0 ? <div aria-hidden className={`w-full ${css.tall}`} style={{ '--tall': `${tall}px` } as Vars} /> : <div aria-hidden className="h-6 w-full @3xl:h-10" />;
      if (str(item, 'ends') === 'round' && thick > 2) return <hr className={join('w-full rounded-full border-0', !borderColor && 'bg-current/15', width?.className)} style={{ height: thick, ...(borderColor && { background: borderColor }), ...width?.style, marginInline: 'auto' }} />;
      // A line has no place of its own to choose, so a shorter one is in the middle.
      return <hr className={join('w-full border-t border-current/15', width?.className)} style={thick > 1 || borderColor || width ? { ...(thick > 1 && { borderTopWidth: thick }), ...(borderColor && { borderColor }), ...(width && { ...width.style, marginInline: 'auto' }) } : undefined} />;
    }
    case 'list': return <ListBlock item={item} ctx={ctx} />;
    case 'fold': return <FoldBlock item={item} ctx={ctx} />;
    case 'tabs': return <TabsBlock item={item} ctx={ctx} />;
    case 'popup': {
      const tone = pick(item, 'tone', 'plain'), look = boxOf(item, undefined, behind(ctx)), src = ctx.image(str(item, 'image')), text = textOr(str(item, 'text'), ctx, 'text');
      const plain = tone === 'plain' && !str(item, 'fill') && !num(item, 'border', 0);
      return (
        <PopupLink label={textOr(str(item, 'buttonLabel'), ctx, 'buttonLabel')!} heading={str(item, 'heading')} drawer={str(item, 'opens') === 'side'} preview={ctx.preview} style={look?.style}
          className={join('inline-flex max-w-full items-center justify-center text-center font-semibold [overflow-wrap:anywhere] [--grow:1.05]', plain ? 'min-h-11 underline decoration-1 underline-offset-4' : 'min-h-12 rounded-[var(--shop-button-radius)] px-6 [--pad-x:1.5rem]',
            tone !== 'plain' && buttonTone(TONE[tone as keyof typeof TONE]), look?.className)}>
          {text && <RichText text={text} base={ctx.base} className="leading-relaxed" />}
          {src && <Img src={src} alt={str(item, 'alt') ?? ''} sizes="(min-width: 448px) 24rem, 100vw" className="w-full rounded-[min(var(--shop-radius),16px)]" />}
        </PopupLink>
      );
    }
    case 'quote': return <QuoteBlock item={item} ctx={ctx} />;
    case 'label': return <LabelBlock item={item} ctx={ctx} />;
    case 'countdown': return <CountdownBlock item={item} ctx={ctx} />;
    case 'products': return <ProductsBlock item={item} ctx={ctx} textClass={surfaceText(ctx)} />;
    case 'reviews': return <ReviewsBlock item={item} ctx={ctx} />;
    case 'form': return <FormCard id={str(item, 'form')} ctx={ctx} />;
    case 'social': return <SocialBlock item={item} ctx={ctx} />;
    case 'pay': return <PayBlock item={item} ctx={ctx} />;
    case 'copyright': return <CopyrightBlock item={item} ctx={ctx} />;
    case 'details': return <DetailsBlock item={item} ctx={ctx} />;
    case 'hours': return <HoursBlock item={item} ctx={ctx} />;
    case 'search': return <SearchBlock item={item} ctx={ctx} />;
    // Drawn by Group, which knows the blocks around it.
    case 'group': return null;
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
  const id = url && youtubeId(url), words = str(item, 'videoWords');
  // The picture has the design; on one that opens YouTube the sign to play moves with it.
  const moves = boxOf({ hover: item.hover }), look = boxOf({ ...item, hover: null }), file = boxOf(item);
  const color = str(item, 'textColor');
  const shape = 'aspect-video w-full rounded-[var(--shop-radius)]', width = widthOf(item);
  const play = <span className="absolute inset-0 grid place-items-center"><span className="grid size-14 place-items-center rounded-full bg-black/70 text-white"><Play className="size-6 fill-current" aria-hidden /></span></span>;
  return (
    <figure className={join('flex w-full flex-col gap-2', width?.className)} style={width?.style}>
      {!url ? <span className={join('relative block', moves?.className)}><Picture src={null} preview className={join(shape, look?.className)} style={look?.style} />{play}</span>
        : id ? (
          <a href={`https://www.youtube.com/watch?v=${id}`} target="_blank" rel="noopener noreferrer" aria-label={words ? `${words}. ${ctx.t('playOnYouTube')}` : caption ?? ctx.t('playOnYouTube')} className={join('relative block', moves?.className)}>
            <Img src={ctx.image(str(item, 'cover')) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`} className={join(`${shape} object-cover`, look?.className)} style={look?.style} />{play}
          </a>
        ) : <video src={url} controls preload="metadata" playsInline {...playerOf(item, ctx)} className={join(`${shape} bg-black${videoFit(item)}`, file?.className)} style={file?.style} />}
      {caption && <figcaption data-field="caption" style={color ? { color } : undefined} className={color ? 'text-sm' : 'text-sm opacity-70'}>{caption}</figcaption>}
    </figure>
  );
}

/** Blocks with marks, stars or prices in the shop's colors. */
const PAINTED: ReadonlySet<BlockKind> = new Set(['list', 'quote', 'products', 'details', 'hours', 'reviews']);
/** The color something counts with on a picture nobody knows the colors of: dark under light words, and the other way round. */
const underWords = (words: string | null): string => (words && readableOn(words) === '#ffffff' ? '#ededed' : '#1c1c1c');

// ---------------------------------------------------------------------------
// Groups, and the place of every block in its column or group

const ALONG: Record<string, string> = { start: 'justify-start', middle: 'justify-center', end: 'justify-end', spread: 'justify-between' };
const ACROSS: Record<string, string> = { start: 'items-start', middle: 'items-center', end: 'items-end', spread: 'items-stretch' };
const WIDE_ACROSS: Record<string, string> = { start: '@3xl:items-start', middle: '@3xl:items-center', end: '@3xl:items-end', spread: '@3xl:items-stretch' };
/** The side of a group whose blocks are under each other, for those that choose none. */
const SIDE_OF: Record<string, string> = { middle: 'center', end: 'right' };

/**
 * How a block shares a row with the others. Words are as wide as they need to be and go on more lines before they move to the next row; a button
 * or an icon keeps its size; the rest share the room. `share` is a width the owner chose. `wide`: only there, as the blocks are under each other on phones.
 */
const IN_ROW: Record<'share' | 'words' | 'small' | 'rest', { all: string; wide: string }> = {
  share: { all: '[flex:0_1_max(min(100%,4rem),var(--share))]', wide: '@3xl:[flex:0_1_max(min(100%,4rem),var(--share))]' },
  words: { all: 'max-w-max [flex:1_1_min(100%,6rem)] @3xl:[flex:1_1_min(100%,8rem)]', wide: '@3xl:max-w-max @3xl:[flex:1_1_min(100%,8rem)]' },
  small: { all: 'max-w-full [flex:0_1_auto]', wide: 'max-w-full @3xl:[flex:0_1_auto]' },
  rest: { all: '[flex:1_1_min(100%,6rem)] @3xl:[flex:1_1_min(100%,8rem)]', wide: '@3xl:[flex:1_1_min(100%,8rem)]' },
};
function inRow(item: FieldValues): keyof typeof IN_ROW {
  if (num(item, 'width', 100) < 100) return 'share';
  switch (kindOf(item)) {
    case 'heading': case 'text': case 'list': case 'quote': case 'pay': case 'copyright': case 'details': case 'hours': return 'words';
    case 'button': return pick(item, 'buttonWide', 'auto') !== 'auto' ? 'rest' : 'small';
    case 'label': case 'icon': case 'chat': case 'popup': case 'social': case 'countdown': return 'small';
    default: return 'rest';
  }
}

/** Whether nothing in a block can be pressed, so a link can go around it. */
function still(item: FieldValues): boolean {
  switch (kindOf(item)) {
    case 'heading': case 'icon': case 'line': case 'list': case 'quote': case 'label': case 'countdown': case 'pay': case 'copyright': case 'hours': return true;
    case 'text': return !parseRichText(str(item, 'text') ?? '').some((part) => part.lines.some((words) => words.some((piece) => piece.link)));
    case 'image': case 'group': return !str(item, 'link');
    default: return false;
  }
}
/** The link of a whole group; null when it has none, or when something in it is a link or a button itself. */
export const groupLink = (items: FieldValues[], index: number): string | null =>
  (blocksUnder(items, index).every((i) => isHidden(items, i) || still(items[i])) ? str(items[index], 'link') : null);

/** The section's blocks: all of them, those that are drawn, and which is the page's main heading. */
interface Tree { items: FieldValues[]; drawn: ReadonlySet<number>; main: number }
interface PlacedProps {
  index: number; tree: Tree; ctx: SectionContext;
  /** The colors for PAINTED blocks, when they lie on the section's own picture. */
  onPicture?: CSSProperties;
  /** In a group with its blocks side by side: on phones too, or only on wide screens. */
  row?: 'all' | 'wide';
  /** Its side, when it has none of its own. */
  side?: string;
}

/** A block at its place in a column or a group. */
function Placed({ index, tree, ctx, onPicture, row, side = 'left' }: PlacedProps) {
  const { items, drawn } = tree, item = items[index], kind = kindOf(item);
  const align = item.left === 'yes' ? 'left' : pick(item, 'align', side);
  const onPhone = pick(item, 'phoneAlign', 'same');
  const place = placeOf(item);
  const width = num(item, 'width', 100), shares = !!row && width < 100;
  const onPhones = row === 'all' ? phoneShareOf(item) : undefined;
  const style: Vars = {
    ...(onPicture && PAINTED.has(kind) && onPicture), ...place.attributes.style,
    // Marks take the color of a group's words, but not on a color of the block's own.
    ...(!!item.inGroup && !!str(item, 'fill') && { '--mark': 'initial' }),
    // The blocks of a row and the spaces between them together are the whole row.
    ...(shares && { '--share': `calc(${width}% - ${(100 - width) / 100} * var(--between))` }),
    ...onPhones?.style,
  };
  // A group goes with the countdowns in it when there is nothing else there.
  const ends = !ctx.preview && (kind === 'countdown' || (kind === 'group' && blocksUnder(items, index).every((i) => !drawn.has(i) || ['countdown', 'group'].includes(kindOf(items[i])))));
  const raised = hasSearch([item, ...(kind === 'group' ? blocksUnder(items, index).map((i) => items[i]) : [])]);
  const own = shares || onPhones ? { ...item, ...(shares && { width: null }), ...(onPhones && { phoneWidth: null }) } : item;
  return (
    <div {...itemAttr(index)} {...place.attributes} style={Object.keys(style).length ? style : undefined}
      className={join(`flex flex-col ${row === 'all' ? '' : 'w-full'} ${ALIGN[onPhone === 'same' ? align : onPhone]} ${onPhone === 'same' ? '' : WIDE_ALIGN[align]} ${SHOWN[pick(item, 'show', 'all')][ctx.preview ? 'preview' : 'shop']}`,
        row && `min-w-0 ${row === 'wide' ? '@3xl:w-auto' : ''} ${IN_ROW[inRow(item)][row]}`, onPhones?.className, place.className, ends && css.vanish, raised && RAISED)}>
      {kind === 'group' ? <Group item={own} index={index} tree={tree} ctx={ctx} onPicture={onPicture} /> : <Block item={own} ctx={ctx} main={index === tree.main} />}
    </div>
  );
}

/** Blocks in a box of their own, under each other or side by side, over a color or a picture. */
function Group({ item, index, tree, ctx, onPicture }: { item: FieldValues; index: number; tree: Tree; ctx: SectionContext; onPicture?: CSSProperties }) {
  const { colors, design } = ctx.theme;
  const src = ctx.image(str(item, 'image')), fill = str(item, 'fill'), layer = layerOf(item, 'even');
  const words = str(item, 'textColor') ?? (src ? inkOver(item) : null);
  const back = src ? underWords(words) : fill && solidOn(fill, behind(ctx));
  // What is in it is drawn in colors that can be seen on it, and a see-through one lies on it.
  const set = back ? paintedColors(colors, [back], src ? words ?? '#ffffff' : words) : null;
  const inside = set ? standingOn(ctx, { background: set.background, surface: set.surface }) : ctx;
  const width = widthOf(item), link = groupLink(tree.items, index);
  const look = both(boxOf(src ? { ...item, fill: null } : item, colors, behind(ctx)), link ? undefined : width);
  const beside = pick(item, 'flow', 'down') === 'beside', row = !beside ? undefined : pick(item, 'flowPhone', 'down') === 'beside' ? 'all' : 'wide';
  const across = pick(item, 'across', 'start');
  const between = num(item, 'between', 16), tall = num(item, 'minTall', 0);
  const style: Vars = {
    ...look?.style, ...(set && { ...colorCssVars(set), ...buttonFit(design, set), '--mark': words ?? 'initial' } as Vars), ...(src && { color: words ?? '#ffffff' }),
    // What a whole picture leaves free at its sides fits the words too.
    ...(src && back && str(item, 'fit') === 'whole' && { background: back }),
    // Like every size in pixels, smaller on phones; a usual space stays.
    '--between': `${between}px`, '--between-low': `${Math.min(between, Math.round(16 + (between - 16) * 0.6))}px`,
    ...(tall > 0 && { '--least': `${tall}px`, '--least-low': `${Math.round(tall * 0.6)}px` }),
  };
  const children = childrenOf(tree.items, str(item, 'groupId')).filter((i) => tree.drawn.has(i));
  const box = (
    <div style={style} className={join('flex w-full min-w-0 max-w-full grow gap-[var(--between-low)] @3xl:gap-[var(--between)]', ALONG[pick(item, 'along', 'start')],
      !row ? 'flex-col' : row === 'all' ? `flex-wrap ${ACROSS[across]}` : `flex-col @3xl:flex-row ${WIDE_ACROSS[across]}`,
      row && (pick(item, 'wrap', 'yes') === 'no' ? '@3xl:flex-nowrap' : '@3xl:flex-wrap'),
      tall > 0 && 'min-h-[var(--least-low)] @3xl:min-h-[var(--least)]', src && `rounded-[var(--shop-radius)] ${css.pictured}`, look?.className, hasSearch(blocksUnder(tree.items, index).map((i) => tree.items[i])) && RAISED)}>
      {src && (
        <div aria-hidden className={css.backing}>
          {/* Behind the page's main heading, it is what the page opens with. */}
          <Img src={src} eager={groupsOver(tree.items, tree.main).includes(index)} className={join('absolute inset-0 size-full', fitClass(item), focusClass(item))} />
          {layer ? <div className="absolute inset-0" style={layer} /> : <div className="absolute inset-0 bg-black" style={{ opacity: num(item, 'overlay', 40) / 100 }} />}
        </div>
      )}
      {children.map((i) => <Placed key={i} index={i} tree={tree} ctx={inside} onPicture={set ? undefined : onPicture} row={row} side={beside ? undefined : SIDE_OF[across]} />)}
      {!children.length && ctx.preview && <AddHere ctx={ctx} />}
    </div>
  );
  return link ? <div style={width?.style} className={join('flex w-full grow flex-col', width?.className)}><ShopLink link={link} base={ctx.base} className="flex grow flex-col">{box}</ShopLink></div> : box;
}

/** The preview's place for the first block of a column or a group. */
const AddHere = ({ ctx }: { ctx: SectionContext }) =>
  <div className="grid min-h-24 flex-1 place-items-center rounded-[var(--shop-radius)] border border-dashed border-current/30 p-4 text-center text-sm opacity-70">{ctx.t('emptyColumn')}</div>;

export function Blocks({ s, ctx, first }: SectionProps) {
  const { settings } = s;
  const all = rows(s, ctx, (item) => filled(item, ctx, s.items), 0);
  const split = pick(settings, 'split', 'one') as BlockSplit;
  const count = BLOCK_SPLITS[split].length;
  const image = ctx.image(str(settings, 'image'));
  // With a video behind them, words are drawn as on a picture, also while there is none.
  const pictured = !!image || !!str(settings, 'backVideo');
  if (!all.length && !pictured && !ctx.preview) return null;
  // What is in a group stands in the group's column.
  const inColumn = (item: FieldValues, c: number) => !item.inGroup && Math.min(num(item, 'col', 1), count) - 1 === c;
  const columns = Array.from({ length: count }, (_, c): Row[] => all.filter(({ item }) => inColumn(item, c)));
  // On the shop a column whose blocks are all still empty (a picture not chosen yet) leaves its room to the others. One without any blocks is space left on purpose.
  const kept = columns.map((column, c) => ({ column, c })).filter(({ column, c }) => ctx.preview || column.length || !s.items.some((item) => inColumn(item, c)));
  const grid: BlockSplit = kept.length === count ? split : (['one', 'one', 'two', 'three', 'four', 'five'] as const)[kept.length];
  const phone = pick(settings, 'phone', 'stack');
  const drawn = new Set(all.map(({ index }) => index!));
  const tree: Tree = { items: s.items, drawn, main: first ? blockOrder(s).find((i) => drawn.has(i) && isMainHeading(s.items[i], i, s.items)) ?? -1 : -1 };
  // What the newer blocks draw in the shop's colors has to be seen on the section's own picture too.
  const ink = pictured && !s.style?.textColor ? inkOver(settings) : null, words = s.style?.textColor ?? ink, under = underWords(words), box = pick(settings, 'box', 'none');
  const onPicture = pictured && box === 'none'
    ? colorCssVars(paintedColors(ctx.theme.colors, [under], words ?? '#ffffff')) as CSSProperties : undefined;
  // A see-through block lies on its column's card, on the section's own picture, or on the section.
  const { background, surface } = ctx.on ?? ctx.theme.colors;
  const inside = standingOn(ctx, { background: box === 'card' ? surface : pictured ? under : background, surface });
  const body = (
    <div className={join(`grid w-full ${GAP[pick(settings, 'gap', 'normal')]} ${phone === 'side' ? SIDE[grid] : COLUMNS[grid]}`, settings.valign === 'baseline' && (phone === 'side' ? 'items-baseline' : '@3xl:items-baseline'))}>
      {kept.map(({ column, c }) => (
        <div key={c} data-col={c + 1} style={phone === 'reverse' ? { order: count - c } : undefined}
          className={`flex min-w-0 flex-col gap-4 ${VALIGN[pick(settings, 'valign', 'top')]} ${phone === 'reverse' ? '@3xl:!order-none' : ''} ${column.length || ctx.preview ? BOX[pick(settings, 'box', 'none')] : '@max-3xl:hidden'}`}>
          {column.map(({ index }, i) => <Placed key={i} index={index!} tree={tree} ctx={inside} onPicture={onPicture} />)}
          {!column.length && ctx.preview && <AddHere ctx={ctx} />}
        </div>
      ))}
    </div>
  );
  const height = HEIGHT[pick(settings, 'height', 'auto')];
  if (!pictured) return height ? <section className={`grid items-center ${height}`}>{body}</section> : <section>{all.length || ctx.preview ? body : <Empty ctx={ctx} />}</section>;
  const layer = layerOf(settings, 'even'), shade = layer ?? { opacity: num(settings, 'overlay', 40) / 100 }, black = layer ? '' : ' bg-black';
  const film = <Film values={settings} ctx={ctx} shade={{ background: '#000000', ...shade }} />;
  const lies = join(fitClass(settings), focusClass(settings)), whole = !!image && str(settings, 'fit') === 'whole';
  // What a whole picture leaves free at its sides fits the words too.
  const tint = ink || whole ? { ...(ink && { color: ink }), ...(whole && { background: under }) } : undefined;
  // The suggestions of a search field can be longer than the section: only the picture is cut off.
  if (hasSearch(s.items)) return (
    <section style={tint} className={join(`isolate grid items-center rounded-[var(--shop-radius)] text-white ${height} ${css.round}`, RAISED)}>
      <div aria-hidden className={css.backing}>
        {image ? <Img src={image} eager={first} className={`absolute inset-0 size-full ${lies}`} /> : <NoCover />}
        <div className={`absolute inset-0${black}`} style={shade} />
      </div>
      {film}
      <div className={`p-6 @3xl:p-10 ${css.inset}${filmRoom(settings)}`}>{body}</div>
    </section>
  );
  return (
    // Blocks that come into view look for what scrolls around them: a box that only cuts off must not count as that.
    <section style={tint} className={join(`relative isolate grid items-center overflow-hidden rounded-[var(--shop-radius)] text-white ${height} ${css.round}`, all.some(({ item }) => pick(item, 'enter', 'none') !== 'none') && css.clipped)}>
      {image ? <Img src={image} eager={first} className={`absolute inset-0 -z-10 size-full ${lies}`} /> : <NoCover />}
      <div aria-hidden className={`absolute inset-0 -z-10${black}`} style={shade} />
      {film}
      <div className={`p-6 @3xl:p-10 ${css.inset}${filmRoom(settings)}`}>{body}</div>
    </section>
  );
}
