/**
 * The second half of the home page sections: columns, collage, collection
 * tiles, one featured product, numbers, a running line, before and after, a
 * lookbook, steps, contact details, a quote and a divider. Same rules as
 * shop-sections.tsx: our own markup only, texts escaped by React, links
 * through ShopLink, and the two parts that need a browser (before and after,
 * lookbook) get plain texts and addresses, never functions.
 */
import type { CSSProperties } from 'react';
import Link from './shop-nav';
import { Clock, Mail, MapPin, MessageCircle, Pause, Phone, Play, Quote as QuoteIcon } from 'lucide-react';
import { solidOn } from '@/lib/commerce/shop-color-value';
import { productPath } from '@/lib/commerce/shop-paths';
import { shopHref, type FieldValues } from '@/lib/commerce/shop-sections';
import { contrastRatio, readableOn } from '@/lib/commerce/shop-templates';
import { BeforeAfter } from './before-after';
import { evenOf, inkOver, layerOf } from './design';
import { Lookbook, type LookPoint } from './lookbook';
import { QuickAdd } from './quick-add';
import { RichText } from './rich-text';
import { FeaturedPhotos } from './featured-photos';
import { FinerRows } from './finer-rows';
import { shapeClass } from './section-options';
import { BlockHeading, Button, Empty, itemAttr, MoreLink, num, Picture, priceOf, rows, str, textOr, Title, type SectionProps } from './section-kit';
import { ShopLink } from './shop-link';
import { FeaturedBuy } from './shop-sections-buy';
import { Bento } from './shop-sections-new';
import css from './shop.module.css';

const ROUND = `rounded-[var(--shop-radius)] ${css.round}`;
/** Side-by-side blocks: one a row on phones, then as many as there are. */
const GRID = ['', '', '@2xl:grid-cols-2', '@2xl:grid-cols-2 @3xl:grid-cols-3', '@2xl:grid-cols-2 @5xl:grid-cols-4', '@2xl:grid-cols-2 @5xl:grid-cols-5'] as const;
/** A dark fade under white text on a picture. */
const FADE = 'absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent';

export function Columns({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'image') || str(i, 'heading') || str(i, 'text'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  const center = s.settings.align === 'center';
  return (
    <section className={`flex flex-col gap-5 ${center ? 'text-center' : ''}`}>
      {title && <Title>{title}</Title>}
      <FinerRows values={s.settings} ctx={ctx} label={title ?? ctx.t('slider.cards')} titled={!!title} words gap="gap-x-5 gap-y-8" usual={`grid gap-x-5 gap-y-8 ${GRID[Math.min(items.length, 4)]}`} usualColumns={Math.min(items.length, 4)}>
        {items.map(({ item, index }, i) => {
          const head = textOr(str(item, 'heading'), ctx, 'heading');
          const body = textOr(str(item, 'text'), ctx, 'text');
          const label = str(item, 'buttonLabel');
          return (
            <div key={i} {...itemAttr(index)} className={`flex flex-col gap-2 ${center ? 'items-center' : 'items-start'}`}>
              <Picture src={ctx.image(str(item, 'image'))} alt={str(item, 'alt') ?? ''} preview={ctx.preview} sizes="(min-width: 768px) 33vw, 100vw" className={`mb-1 ${shapeClass(s.settings, 'aspect-[4/3]', !ctx.image(str(item, 'image')))} w-full ${ROUND}`} />
              {head && <BlockHeading under={title}>{head}</BlockHeading>}
              {body && <RichText text={body} base={ctx.base} className="opacity-80" />}
              {label && <MoreLink link={str(item, 'buttonLink') ?? '/all'} base={ctx.base} label={label} />}
            </div>
          );
        })}
      </FinerRows>
    </section>
  );
}

export function Collage({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'image'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  const right = s.settings.imageSide === 'right';
  const three = items.length === 3, even = evenOf(s.settings);
  const layer = layerOf(s.settings, 'below', { even, fixed: true }), ink = s.style?.textColor ? null : inkOver(s.settings, even);
  return (
    <section className="flex flex-col gap-4">
      {title && <Title>{title}</Title>}
      <div className={`grid gap-3 @2xl:gap-4 ${items.length > 1 ? 'grid-cols-2' : ''}`}>
        {items.map(({ item, index }, i) => {
          const head = textOr(str(item, 'heading'), ctx, 'heading');
          const large = three && i === 0;
          return (
            <div key={i} {...itemAttr(index)} className={`relative isolate overflow-hidden ${ROUND} ${large
              ? `col-span-2 aspect-[4/3] @2xl:col-span-1 @2xl:row-span-2 @2xl:aspect-auto ${right ? '@2xl:order-last @2xl:col-start-2' : ''}`
              : three ? 'aspect-square @2xl:aspect-[16/10]' : items.length === 1 ? 'aspect-[16/9]' : 'aspect-[3/4] @2xl:aspect-[4/3]'} ${three && right && i > 0 ? '@2xl:col-start-1' : ''}`}>
              <ShopLink link={str(item, 'link')} base={ctx.base} className="group block size-full">
                <Picture src={ctx.image(str(item, 'image'))} preview={ctx.preview} alt={head ?? ''} sizes={large ? '(min-width: 672px) 50vw, 100vw' : '50vw'}
                  className="absolute inset-0 size-full transition duration-500 group-hover:scale-[1.03]" />
                {head && (
                  <>
                    {layer ? <span aria-hidden className="absolute inset-0" style={layer} /> : <span aria-hidden className={FADE} />}
                    <div style={ink ? { color: ink } : undefined} className="absolute inset-x-0 bottom-0 p-4 text-white @2xl:p-6"><BlockHeading under={title} className={`font-semibold ${large ? 'text-2xl' : 'text-lg'}`}>{head}</BlockHeading></div>
                  </>
                )}
              </ShopLink>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function CollectionList({ s, ctx }: SectionProps) {
  // A collection that is gone or not published is left out, like everywhere on the shop.
  const items = rows(s, ctx, (i) => ctx.collections?.[str(i, 'collection') ?? ''], 4);
  if (!items.length) return null;
  const title = str(s.settings, 'title') ?? ctx.t('collections');
  const usual = ctx.theme.layout.image === 'portrait' ? 'aspect-[3/4]' : 'aspect-square', even = evenOf(s.settings);
  const layer = layerOf(s.settings, 'below', { even, fixed: true }), ink = s.style?.textColor ? null : inkOver(s.settings, even);
  // Uneven tiles fill their place, so their names are written on the pictures.
  const bento = str(s.settings, 'arrange') === 'bento';
  if (bento) return (
    <section className="flex flex-col gap-4">
      <Title field="title">{title}</Title>
      <Bento gap="gap-3 @2xl:gap-4">
        {items.map(({ item, index }, i) => {
          const collection = ctx.collections?.[str(item, 'collection') ?? ''];
          const first = collection && ctx.products.find((p) => collection.productIds.includes(p.id) && p.images[0]);
          const name = str(item, 'heading') ?? collection?.title ?? ctx.t('sample.collection');
          return {
            key: i,
            index,
            node: (
              <ShopLink link={collection ? `/collections/${collection.slug}` : null} base={ctx.base} className="group block size-full">
                <div style={ink ? { color: ink } : undefined} className={`relative isolate size-full overflow-hidden text-white ${ROUND}`}>
                  <Picture src={str(item, 'image') ? ctx.image(str(item, 'image')) : first?.images[0] ?? null} preview sizes="(min-width: 768px) 50vw, 100vw" className="absolute inset-0 -z-10 size-full transition duration-500 group-hover:scale-[1.03]" />
                  {layer ? <span aria-hidden className="absolute inset-0 -z-10" style={layer} /> : <span aria-hidden className={`${FADE} -z-10`} />}
                  <div className="absolute inset-x-0 bottom-0 p-3 @2xl:p-4">
                    <BlockHeading under={title} className="text-base font-semibold [overflow-wrap:anywhere] group-hover:underline">{name}</BlockHeading>
                  </div>
                </div>
              </ShopLink>
            ),
          };
        })}
      </Bento>
    </section>
  );
  return (
    <section className="flex flex-col gap-4">
      <Title field="title">{title}</Title>
      <FinerRows values={s.settings} ctx={ctx} label={title} gap="gap-x-3 gap-y-5 @2xl:gap-x-4" usual={`grid grid-cols-2 gap-x-3 gap-y-5 @2xl:gap-x-4 ${items.length % 3 === 0 ? '@2xl:grid-cols-3' : '@3xl:grid-cols-4'}`} usualColumns={4}>
        {items.map(({ item, index }, i) => {
          const collection = ctx.collections?.[str(item, 'collection') ?? ''];
          const first = collection && ctx.products.find((p) => collection.productIds.includes(p.id) && p.images[0]);
          const name = str(item, 'heading') ?? collection?.title ?? ctx.t('sample.collection');
          const src = ctx.image(str(item, 'image')) ?? first?.images[0] ?? null;
          if (str(s.settings, 'nameAt') === 'on') return (
            <div key={i} {...itemAttr(index)}>
              <ShopLink link={collection ? `/collections/${collection.slug}` : null} base={ctx.base} className="group block">
                <div style={ink ? { color: ink } : undefined} className={`relative isolate w-full overflow-hidden text-white ${shapeClass(s.settings, usual, !src)} ${ROUND}`}>
                  <Picture src={src} preview sizes="(min-width: 768px) 25vw, 50vw" className="relative -z-10 size-full transition duration-500 group-hover:scale-[1.03]" />
                  {layer ? <span aria-hidden className="absolute inset-0 -z-10" style={layer} /> : <span aria-hidden className={`${FADE} -z-10`} />}
                  <div className={`absolute ${str(s.settings, 'shape') === 'round' ? 'inset-0 grid place-content-center p-4 text-center' : 'inset-x-0 bottom-0 p-3 @2xl:p-4'}`}>
                    <BlockHeading under={title} className="text-base font-semibold group-hover:underline">{name}</BlockHeading>
                  </div>
                </div>
              </ShopLink>
            </div>
          );
          return (
            <div key={i} {...itemAttr(index)}>
              <ShopLink link={collection ? `/collections/${collection.slug}` : null} base={ctx.base} className="group flex flex-col gap-2">
                <span className={`block w-full overflow-hidden bg-black/5 ${shapeClass(s.settings, usual, !src)} ${ROUND}`}>
                  <Picture src={src} preview sizes="(min-width: 768px) 25vw, 50vw" className="size-full transition duration-500 group-hover:scale-[1.03]" />
                </span>
                <BlockHeading under={title} className="text-base font-semibold group-hover:underline">{name}</BlockHeading>
              </ShopLink>
            </div>
          );
        })}
      </FinerRows>
    </section>
  );
}

export function FeaturedProduct({ s, ctx }: SectionProps) {
  const product = ctx.products.find((p) => p.id === str(s.settings, 'product'));
  if (!product && !ctx.preview) return null;
  const { t } = ctx;
  const price = product && priceOf(product, ctx);
  const only = product?.variants.length === 1 && product.variants[0].inStock ? product.variants[0] : null;
  const kicker = str(s.settings, 'heading');
  // The shop's own words may be marked; a product's description is plain text.
  const own = str(s.settings, 'text') ?? (product?.description ? null : textOr(null, ctx, 'text'));
  const href = product ? productPath(ctx.handle, product) : null;
  return (
    <section className="grid items-center gap-6 @3xl:grid-cols-2 @3xl:gap-12">
      {product && product.images.length > 1 && str(s.settings, 'photos') === 'all' ? (
        <div className={`min-w-0 ${s.settings.imageSide === 'right' ? '@3xl:order-2' : ''}`}><FeaturedPhotos images={product.images} name={product.name} portrait={ctx.theme.layout.image === 'portrait'} /></div>
      ) : <div className={`overflow-hidden bg-black/5 ${ROUND} ${ctx.theme.layout.image === 'portrait' ? 'aspect-[4/5]' : 'aspect-square'} ${s.settings.imageSide === 'right' ? '@3xl:order-2' : ''}`}>
        <Picture src={product?.images[0] ?? null} preview alt={product?.name} sizes="(min-width: 768px) 50vw, 100vw" className="size-full" />
      </div>}
      <div className="flex flex-col items-start gap-3">
        {kicker && <p className="text-sm font-semibold opacity-80">{kicker}</p>}
        <h2 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{product?.name ?? t('sample.product')}</h2>
        {price && (
          <p className="flex flex-wrap items-baseline gap-x-3 text-lg">
            <span className="font-semibold text-[var(--shop-primary)]">{price.now}</span>
            {price.before && <s className="text-base opacity-60">{price.before}</s>}
            {price.soldOut && <span className="text-sm font-medium">{t('soldOut')}</span>}
          </p>
        )}
        {own ? <RichText text={own} base={ctx.base} className="opacity-80" /> : <p className="line-clamp-6 whitespace-pre-line opacity-80">{product?.description}</p>}
        {product && str(s.settings, 'buyHere') === 'yes' ? (
          <>
            <FeaturedBuy key={product.id} handle={ctx.handle} product={product} currency={ctx.currency} code={ctx.theme.layout.look?.code} />
            <Link href={productPath(ctx.handle, product)} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">{t('viewProduct')}</Link>
          </>
        ) : <div className="mt-2 flex w-full flex-wrap items-center gap-x-5 gap-y-2">
          {only && <div className="w-full max-w-56"><QuickAdd handle={ctx.handle} variantId={only.id} available={only.available} label={t('addToCart')} addedLabel={t('card.added')} /></div>}
          {href && (only
            ? <Link href={href} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">{t('viewProduct')}</Link>
            : <Link href={href} className="inline-flex h-12 items-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 font-semibold text-[var(--shop-on-primary)]">{t('viewProduct')}</Link>)}
          {!href && <Button link={null} base={ctx.base} label={t('viewProduct')} />}
        </div>}
      </div>
    </section>
  );
}

export function Stats({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'value'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  const wide = ['', '', '', '@2xl:grid-cols-3', '@2xl:grid-cols-4'][items.length];
  return (
    <section className="flex flex-col gap-6 text-center">
      {title && <Title>{title}</Title>}
      <dl className={`grid gap-x-4 gap-y-8 ${items.length > 1 ? 'grid-cols-2' : ''} ${wide}`}>
        {items.map(({ item, index }, i) => (
          <div key={i} {...itemAttr(index)} className={`flex flex-col-reverse justify-end gap-1 ${items.length === 3 && i === 2 ? 'col-span-2 @2xl:col-span-1' : ''}`}>
            <dt className="opacity-80">{textOr(str(item, 'text'), ctx, 'text')}</dt>
            <dd className={`text-3xl font-semibold @2xl:text-5xl ${css.heading}`}>{textOr(str(item, 'value'), ctx, 'value')}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const MARQUEE_GAP: Record<string, string> = { none: 'px-0', small: 'px-2 @2xl:px-3', large: 'px-10 @2xl:px-16' };

export function Marquee({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'text') || ctx.image(str(i, 'image')), 3).map(({ item, index }) => {
    const src = ctx.image(str(item, 'image'));
    return { index, src, text: src ? str(item, 'text') : textOr(str(item, 'text'), ctx, 'text'), target: shopHref(str(item, 'link'), ctx.base) };
  });
  if (!items.length) return null;
  const length = items.reduce((n, i) => n + (i.text?.length ?? 0) + (i.src ? 6 : 0) + 4, 0);
  // One run is at least as wide as a large screen, so the line never shows a gap.
  const repeats = Math.min(12, Math.ceil(170 / length));
  const pace = s.settings.speed === 'slow' ? 0.34 : s.settings.speed === 'fast' ? 0.12 : 0.2;
  const gap = str(s.settings, 'gap') ?? '';
  const space = MARQUEE_GAP[gap] ?? 'px-5 @2xl:px-8';
  const outline = str(s.settings, 'lettering') === 'outline' ? css.outline : '';
  const run = (again: boolean) => (
    <ul style={str(s.settings, 'way') === 'right' ? { animationDirection: 'reverse' } : undefined} className={css.run} aria-hidden={again || undefined} data-again={again || undefined}>
      {Array.from({ length: repeats }, (_, r) => items.map(({ text, src, target, index }, i) => {
        const copy = again || r > 0;
        const words = (
          <span className={`flex items-center gap-3 ${src || target ? 'min-h-11 ' : ''}${space}`}>
            {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
            {src && <img src={src} alt={text ? '' : ctx.t('sectionMarquee.picture')} className="h-10 w-auto max-w-40 object-contain @2xl:h-12" />}
            {text && <span className={outline}>{text}</span>}
          </span>
        );
        // A copy is for the eye only: its link can be pressed, but the keyboard and screen readers meet each link once.
        return (
          <li key={`${r}-${i}`} {...(copy ? {} : itemAttr(index))} aria-hidden={r > 0 || undefined} data-again={r > 0 || undefined}
            className={`flex shrink-0 items-center whitespace-nowrap text-lg font-semibold @2xl:text-2xl ${css.heading}`}>
            {!target ? words : target.external
              ? <a href={target.href} target="_blank" rel="noopener noreferrer nofollow" tabIndex={copy ? -1 : undefined} className="focus-visible:!-outline-offset-4">{words}</a>
              : <Link href={target.href} tabIndex={copy ? -1 : undefined} className="focus-visible:!-outline-offset-4">{words}</Link>}
            {gap !== 'none' && <span aria-hidden className="size-1.5 rounded-full bg-current opacity-40" />}
          </li>
        );
      }))}
    </ul>
  );
  return (
    <section className={`${css.marquee} ${s.style?.scheme ? '' : 'border-y border-current/15'} py-4 @2xl:py-5`} style={{ '--dur': `${Math.round(length * repeats * pace)}s` } as CSSProperties}>
      {run(false)}
      {run(true)}
      <label className="absolute inset-y-0 right-0 grid w-11 cursor-pointer place-items-center bg-[var(--shop-bg)] text-[var(--shop-text)]">
        <input type="checkbox" className="sr-only" aria-label={ctx.t('marqueePause')} />
        <Pause className={`size-4 ${css.whenRunning}`} aria-hidden /><Play className={`size-4 ${css.whenStopped}`} aria-hidden />
      </label>
    </section>
  );
}

export function BeforeAfterSection({ s, ctx }: SectionProps) {
  const before = ctx.image(str(s.settings, 'before'));
  const after = ctx.image(str(s.settings, 'after'));
  if (!ctx.preview && (!before || !after)) return null;
  const title = str(s.settings, 'title');
  const caption = str(s.settings, 'caption');
  const labels = { compare: ctx.t('compare.label'), before: str(s.settings, 'beforeWords') ?? ctx.t('compare.before'), after: str(s.settings, 'afterWords') ?? ctx.t('compare.after'), own: !!str(s.settings, 'beforeWords') || !!str(s.settings, 'afterWords') };
  const shape = `block ${shapeClass(s.settings, 'aspect-[4/5]')} w-full${(str(s.settings, 'shape') ?? 'usual') === 'usual' ? ' @2xl:aspect-[16/9]' : ''}`;
  const bar = str(s.settings, 'barColor') && solidOn(str(s.settings, 'barColor')!, '#ffffff');
  return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <div className="overflow-hidden rounded-[var(--shop-radius)]">
        <BeforeAfter labels={labels} labelsAt={str(s.settings, 'labelsAt') as 'top' | 'none' | null} upDown={str(s.settings, 'slideWay') === 'updown'} bar={bar ? { background: bar, color: readableOn(bar) } : undefined} after={<Picture src={after} preview={ctx.preview} alt={labels.after} className={shape} />}
          before={<Picture src={before} preview={ctx.preview} alt={labels.before} className={`${shape} ${before ? '' : 'brightness-90'}`} />} />
      </div>
      {caption && <p className="text-sm opacity-70">{caption}</p>}
    </section>
  );
}

/** The colors of the points on a lookbook; a number that could not be read on its point is drawn in black or white. */
function dotOf(values: FieldValues): { background: string; color: string } | undefined {
  const own = str(values, 'dotColor'), ink = str(values, 'dotInk');
  if (!own) return undefined;
  const background = solidOn(own, '#ffffff'), color = ink && solidOn(ink, background);
  return { background, color: color && contrastRatio(color, background) >= 4.5 ? color : readableOn(background) };
}

export function LookbookSection({ s, ctx }: SectionProps) {
  const image = ctx.image(str(s.settings, 'image'));
  if (!image && !ctx.preview) return null;
  const title = str(s.settings, 'title');
  const points = s.items.flatMap((item, index): LookPoint[] => {
    const product = ctx.products.find((p) => p.id === str(item, 'product'));
    const spot = { index, x: num(item, 'x', 50), y: num(item, 'y', 50) };
    if (!product) return ctx.preview ? [{ ...spot, name: ctx.t('sample.product'), price: '', before: null, href: ctx.base, image: null }] : [];
    const price = priceOf(product, ctx);
    return [{ ...spot, name: product.name, price: price.now, before: price.before, href: productPath(ctx.handle, product), image: product.images[0] ?? null }];
  });
  const named = str(s.settings, 'pinNames') === 'yes';
  const pins = (
    <Lookbook points={points} dot={dotOf(s.settings)} labels={{ view: ctx.t('viewProduct'), close: ctx.t('close') }}>
      {/* The picture keeps its own proportions, so the points stay where they were put. */}
      <Picture src={image} preview={ctx.preview} alt={title ?? ''} className={`block w-full ${image ? 'h-auto' : 'aspect-[16/10]'} ${ROUND}`} />
    </Lookbook>
  );
  return (
    <section className="flex flex-col gap-4">
      {title && <div className={`${css.inset} ${css.above}`}><Title>{title}</Title></div>}
      {named ? (
        // Each point says its product on hover and focus; those near a side open towards the middle.
        <div className={css.named} data-left={points.filter((p) => p.x < 30).map((p) => p.index).join(' ')} data-right={points.filter((p) => p.x > 70).map((p) => p.index).join(' ')}>{pins}</div>
      ) : pins}
    </section>
  );
}

export function Steps({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'heading') || str(i, 'text'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  return (
    <section className="flex flex-col gap-5">
      {title && <Title>{title}</Title>}
      <ol className={`grid gap-6 ${GRID[items.length]}`}>
        {items.map(({ item, index }, i) => {
          const head = textOr(str(item, 'heading'), ctx, 'heading');
          const body = textOr(str(item, 'text'), ctx, 'text');
          return (
            <li key={i} {...itemAttr(index)} className="flex gap-4 @2xl:flex-col @2xl:gap-3">
              <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--shop-primary)] font-semibold tabular-nums text-[var(--shop-on-primary)]">{i + 1}</span>
              <div className="flex min-w-0 flex-col gap-1">
                {head && <BlockHeading under={title}>{head}</BlockHeading>}
                {body && <RichText text={body} base={ctx.base} className="opacity-80" />}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function Contact({ s, ctx }: SectionProps) {
  const { t } = ctx;
  const { phone = null, email = null, address = null, hours = null } = ctx.contact ?? {};
  const any = phone || email || address || hours || ctx.whatsappPhone;
  if (!any) return <Empty ctx={ctx} blocks={2} />;
  const row = 'flex min-h-11 items-start gap-3 py-2';
  const icon = 'mt-0.5 size-5 shrink-0 text-[var(--shop-primary)]';
  return (
    <section className={`grid gap-6 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 ring-1 ring-black/5 @2xl:p-8 @3xl:grid-cols-2 @3xl:gap-12 ${css.panel}`}>
      <div className="flex flex-col gap-3">
        <Title field="title">{str(s.settings, 'title') ?? t('pages.contact')}</Title>
        {str(s.settings, 'text') && <p className="opacity-80">{str(s.settings, 'text')}</p>}
        {ctx.whatsappPhone && (
          <a href={`https://wa.me/${ctx.whatsappPhone}`} target="_blank" rel="noopener noreferrer"
            className="mt-1 inline-flex h-12 items-center gap-2 self-start rounded-[var(--shop-button-radius)] bg-[#25d366] px-6 font-semibold text-black">
            <MessageCircle className="size-5" aria-hidden />{t('chatOnWhatsApp')}
          </a>
        )}
      </div>
      <address className="flex flex-col divide-y divide-current/10 not-italic">
        {phone && <div className={row}><Phone className={icon} role="img" aria-label={t('contactPhone')} /><a href={`tel:${phone.replace(/[^+0-9]/g, '')}`} className="hover:underline">{phone}</a></div>}
        {email && <div className={row}><Mail className={icon} role="img" aria-label={t('contactEmail')} /><a href={`mailto:${email}`} className="break-all hover:underline">{email}</a></div>}
        {address && (
          <div className={row}>
            <MapPin className={icon} role="img" aria-label={t('contactAddress')} />
            <div>
              <p className="whitespace-pre-line">{address}</p>
              {/* A link, not a map: the shop loads nothing from other sites. */}
              <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.replace(/\s+/g, ' '))}`} target="_blank" rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">{t('openInMaps')}</a>
            </div>
          </div>
        )}
        {hours && <div className={row}><Clock className={icon} role="img" aria-label={t('contactHours')} /><p>{hours}</p></div>}
      </address>
    </section>
  );
}

export function Quote({ s, ctx }: SectionProps) {
  const quote = textOr(str(s.settings, 'quote'), ctx, 'quote');
  if (!quote) return null;
  const name = textOr(str(s.settings, 'name'), ctx, 'name');
  return (
    <figure className="mx-auto flex max-w-3xl flex-col items-center gap-4 text-center">
      <QuoteIcon className="size-8 text-[var(--shop-primary)]" aria-hidden />
      <blockquote className={`whitespace-pre-line text-2xl leading-snug @2xl:text-3xl ${css.heading}`}>{quote}</blockquote>
      {name && <figcaption className="font-semibold opacity-80">{name}</figcaption>}
    </figure>
  );
}

export function Divider({ s }: SectionProps) {
  return s.settings.look === 'space' ? <div aria-hidden className="h-6 @2xl:h-12" /> : <hr className="border-t border-current/15" />;
}
