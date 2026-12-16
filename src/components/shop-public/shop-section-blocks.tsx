/**
 * The blank section: one to four columns of blocks (heading, text, picture, button, product, video, icon, WhatsApp button, line),
 * each with its own place and its own place on phones. Same rules as shop-sections.tsx. "Phone" is below the width where the shop's
 * header folds its menu (@3xl), like everywhere in the builder.
 */
import { MessageCircle, Play } from 'lucide-react';
import { BLOCK_SPLITS, youtubeId, type BlockKind, type BlockSplit, type FieldValues, type TrustIcon } from '@/lib/commerce/shop-sections';
import { cardLabels, ProductCard } from './product-card';
import { RichText } from './rich-text';
import { Button, Empty, Img, itemAttr, MoreLink, num, Picture, rows, str, textOr, type Row, type SectionContext, type SectionProps } from './section-kit';
import { ShopLink } from './shop-link';
import { TRUST_ICON } from './trust-icons';
import css from './shop.module.css';

const COLUMNS: Record<BlockSplit, string> = {
  one: '', two: '@3xl:grid-cols-2', two_left: '@3xl:grid-cols-[2fr_1fr]', two_right: '@3xl:grid-cols-[1fr_2fr]', three: '@3xl:grid-cols-3', four: '@2xl:grid-cols-2 @3xl:grid-cols-4',
};
/** "Side by side" on phones: the columns stay next to each other at every width. */
const SIDE: Record<BlockSplit, string> = {
  one: '', two: 'grid-cols-2', two_left: 'grid-cols-[2fr_1fr]', two_right: 'grid-cols-[1fr_2fr]', three: 'grid-cols-3', four: 'grid-cols-2 @3xl:grid-cols-4',
};
const GAP: Record<string, string> = { none: 'gap-0', small: 'gap-3', normal: 'gap-5 @3xl:gap-8', large: 'gap-8 @3xl:gap-14' };
const VALIGN: Record<string, string> = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' };
const BOX: Record<string, string> = { none: '', card: 'rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 text-[var(--shop-text)] ring-1 ring-black/5', outline: 'rounded-[var(--shop-radius)] border border-current/20 p-5' };
const HEIGHT: Record<string, string> = {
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
const TONE = { filled: 'primary', accent: 'accent', outline: 'outline' } as const;

const pick = (values: FieldValues, key: string, fallback: string) => str(values, key) ?? fallback;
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
    default: return true;
  }
}

function Block({ item, ctx, main }: { item: FieldValues; ctx: SectionContext; main: boolean }) {
  switch (kindOf(item)) {
    case 'heading': {
      const size = pick(item, 'size', 'large');
      const phone = pick(item, 'phoneSize', 'same');
      const Tag = main ? 'h1' : 'h2';
      return <Tag data-field="text" className={`max-w-full font-semibold leading-tight ${PHONE_SIZE[phone === 'same' ? size : phone]} ${WIDE_SIZE[size]} ${css.heading}`}>{textOr(str(item, 'text'), ctx, 'heading')}</Tag>;
    }
    case 'text': return <RichText text={textOr(str(item, 'text'), ctx, 'text')!} base={ctx.base} className={`max-w-prose opacity-80 ${TEXT_SIZE[pick(item, 'textSize', 'normal')]}`} />;
    case 'image': {
      const shape = pick(item, 'shape', 'auto');
      const src = ctx.image(str(item, 'image'));
      return (
        <div className="max-w-full" style={{ width: `${num(item, 'width', 100)}%` }}>
          <ShopLink link={str(item, 'link')} base={ctx.base} className="block">
            <Picture src={src} preview={ctx.preview} alt={str(item, 'alt') ?? ''} sizes="(min-width: 768px) 50vw, 100vw"
              className={`w-full rounded-[var(--shop-radius)] ${!src && shape === 'auto' ? 'aspect-[4/3]' : SHAPE[shape]}`} />
          </ShopLink>
        </div>
      );
    }
    case 'button': {
      const label = textOr(str(item, 'buttonLabel'), ctx, 'buttonLabel')!;
      const tone = pick(item, 'tone', 'filled');
      const link = str(item, 'buttonLink') ?? '/all';
      return tone === 'plain' ? <MoreLink link={link} base={ctx.base} label={label} field="buttonLabel" /> : <Button link={link} base={ctx.base} label={label} field="buttonLabel" tone={TONE[tone as keyof typeof TONE]} />;
    }
    case 'product': {
      const product = ctx.products.find((p) => p.id === str(item, 'product')) ?? null;
      return product
        ? <div className={`w-full text-left ${SURFACE_CARDS.has(ctx.theme.layout.card) ? 'text-[var(--shop-text)]' : ''}`}><ProductCard handle={ctx.handle} product={product} currency={ctx.currency} layout={ctx.theme.layout} locale={ctx.locale} labels={cardLabels(ctx.t)} /></div>
        : <Picture src={null} preview className="aspect-square w-full rounded-[var(--shop-radius)]" />;
    }
    case 'video': return <VideoBlock item={item} ctx={ctx} />;
    case 'icon': {
      const Icon = TRUST_ICON[pick(item, 'icon', 'truck') as TrustIcon];
      const words = str(item, 'text');
      return (
        <div className="inline-flex items-center gap-3">
          <Icon className="size-7 shrink-0 text-[var(--shop-primary)]" aria-hidden />
          {words && <span data-field="text" className="font-medium">{words}</span>}
        </div>
      );
    }
    case 'chat': {
      const message = str(item, 'message');
      const look = 'inline-flex h-12 items-center gap-2 rounded-[var(--shop-button-radius)] bg-[#25d366] px-6 font-semibold text-black';
      const inside = <><MessageCircle className="size-5" aria-hidden /><span data-field="buttonLabel">{str(item, 'buttonLabel') ?? ctx.t('chatOnWhatsApp')}</span></>;
      return ctx.whatsappPhone
        ? <a href={`https://wa.me/${ctx.whatsappPhone}${message ? `?text=${encodeURIComponent(message)}` : ''}`} target="_blank" rel="noopener noreferrer" className={look}>{inside}</a>
        : <span className={look}>{inside}</span>;
    }
    case 'line': return pick(item, 'look', 'line') === 'space' ? <div aria-hidden className="h-6 w-full @3xl:h-10" /> : <hr className="w-full border-t border-current/15" />;
  }
}

/** A YouTube video is a poster that opens it there; a video file plays here (the shop loads no outside player). */
function VideoBlock({ item, ctx }: { item: FieldValues; ctx: SectionContext }) {
  const url = str(item, 'video');
  const caption = str(item, 'caption');
  const id = url && youtubeId(url);
  const shape = 'aspect-video w-full rounded-[var(--shop-radius)]';
  const play = <span className="absolute inset-0 grid place-items-center"><span className="grid size-14 place-items-center rounded-full bg-black/70 text-white"><Play className="size-6 fill-current" aria-hidden /></span></span>;
  return (
    <figure className="flex w-full flex-col gap-2">
      {!url ? <span className="relative block"><Picture src={null} preview className={shape} />{play}</span>
        : id ? (
          <a href={`https://www.youtube.com/watch?v=${id}`} target="_blank" rel="noopener noreferrer" aria-label={caption ?? ctx.t('playOnYouTube')} className="relative block">
            <Img src={`https://i.ytimg.com/vi/${id}/hqdefault.jpg`} className={`${shape} object-cover`} />{play}
          </a>
        ) : <video src={url} controls preload="metadata" playsInline className={`${shape} bg-black`} />}
      {caption && <figcaption data-field="caption" className="text-sm opacity-70">{caption}</figcaption>}
    </figure>
  );
}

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
  const grid: BlockSplit = kept.length === count ? split : (['one', 'one', 'two', 'three'] as const)[kept.length];
  const phone = pick(settings, 'phone', 'stack');
  const main = first ? all.find(({ item }) => isMainHeading(item))?.item : undefined;
  const body = (
    <div className={`grid w-full ${GAP[pick(settings, 'gap', 'normal')]} ${phone === 'side' ? SIDE[grid] : COLUMNS[grid]}`}>
      {kept.map(({ column, c }) => (
        <div key={c} data-col={c + 1} style={phone === 'reverse' ? { order: count - c } : undefined}
          className={`flex min-w-0 flex-col gap-4 ${VALIGN[pick(settings, 'valign', 'top')]} ${phone === 'reverse' ? '@3xl:!order-none' : ''} ${column.length || ctx.preview ? BOX[pick(settings, 'box', 'none')] : 'max-@3xl:hidden'}`}>
          {column.map(({ item, index }, i) => {
            const align = pick(item, 'align', 'left');
            const onPhone = pick(item, 'phoneAlign', 'same');
            return (
              <div key={i} {...itemAttr(index)} className={`flex w-full flex-col ${ALIGN[onPhone === 'same' ? align : onPhone]} ${onPhone === 'same' ? '' : WIDE_ALIGN[align]} ${SHOWN[pick(item, 'show', 'all')][ctx.preview ? 'preview' : 'shop']}`}>
                <Block item={item} ctx={ctx} main={item === main} />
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
    <section className={`relative isolate grid items-center overflow-hidden rounded-[var(--shop-radius)] text-white ${height} ${css.round}`}>
      <Img src={image} eager={first} className="absolute inset-0 -z-10 size-full object-cover" />
      <div aria-hidden className="absolute inset-0 -z-10 bg-black" style={{ opacity: num(settings, 'overlay', 40) / 100 }} />
      <div className={`p-6 @3xl:p-10 ${css.inset}`}>{body}</div>
    </section>
  );
}
