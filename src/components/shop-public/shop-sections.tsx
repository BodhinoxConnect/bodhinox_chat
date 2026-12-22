/**
 * The shop's home page sections (store plan Phase 2), drawn from the
 * validated content in shop-sections.ts. Pure and shared: the public home
 * page renders it on the server, and the theme editor's live preview renders
 * the same components in the browser with the draft. Text is rendered by
 * React (escaped); images are our media route or the shop's https URL; links
 * are fixed shop paths or https URLs (ShopLink).
 */
import type { CSSProperties, ReactNode } from 'react';
import Link from '@/components/shop-public/shop-nav';
import { MessageCircle, Play } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { categoryPath } from '@/lib/commerce/shop-paths';
import { anchorId, categoryTree, pickCollectionProducts, pickProducts, reachesEdge, showsAt, takesOwnCss, youtubeId, type FieldValues, type ShopSection, type ShopSectionType, type TrustIcon } from '@/lib/commerce/shop-sections';
import { evenOf, inkOver, join, layerOf, sectionLook } from './design';
import { OfferCountdown } from './offer-countdown';
import { cardLabels } from './product-card';
import { ProductCards } from './product-cards';
import { Stars } from './product-reviews';
import { RichText } from './rich-text';
import { RecentlyViewed } from './recently-viewed';
import { Button, Empty, Film, filmRoom, FoldIcon, FoldSign, Img, itemAttr, NoCover, num, Picture, playerOf, rows, standingOn, str, textOr, Title, videoFit, type SectionContext, type SectionProps } from './section-kit';
import { BeforeAfterSection, Collage, CollectionList, Columns, Contact, Divider, FeaturedProduct, LookbookSection, Marquee, Quote, Stats, Steps } from './shop-sections-more';
import { drawOwnCss, ownCssClass } from '@/lib/commerce/shop-css';
import { FinerRows } from './finer-rows';
import { focusClass, shapeClass, TwoPictures } from './section-options';
import { hasSearch, RAISED } from './shop-blocks-shop';
import { ShopLink } from './shop-link';
import { ShopReviewsSection } from './shop-reviews';
import { VisitorSections } from './shop-visitors';
import { SlideShow } from './slide-show';
import { Blocks, HEIGHT, isMainHeading } from './shop-section-blocks';
import { Bento, BlogPosts, Branches, ContentTabsSection, FormSection, PromoProducts, QuickOrderSection } from './shop-sections-new';
import { edgeClip, edgeRoom } from '@/lib/commerce/shop-section-edges';
import { ShopSlider } from './shop-slider';
import { TRUST_ICON } from './trust-icons';
import finer from './finer.module.css';
import css from './shop.module.css';

export type { SectionContext } from './section-kit';

/** How tall each banner style is. The first is how banners looked before the choice existed. */
const PICTURE_HEIGHT: Record<string, string> = {
  medium: 'min-h-[340px] @2xl:min-h-[460px]', small: 'min-h-[220px] @2xl:min-h-[300px]', large: 'min-h-[460px] @2xl:min-h-[620px]', screen: 'min-h-[min(calc(100svh-8rem),860px)]',
};
const BAND_HEIGHT: Record<string, string> = {
  medium: '', small: '', large: 'min-h-[300px] @2xl:min-h-[440px]', screen: 'min-h-[min(calc(100svh-8rem),860px)]',
};

/** The dark layer between a picture and its white text: stronger at the bottom where left-aligned text sits, even behind centred text. */
function shade(strength: number, centered: boolean): string {
  const black = (alpha: number) => `rgb(0 0 0 / ${Math.max(0, Math.min(0.92, alpha)).toFixed(2)})`;
  if (centered) return black((strength / 40) * 0.5);
  return `linear-gradient(to top, ${black((strength / 40) * 0.7)}, ${black((strength / 40) * 0.3)}, ${black((strength - 40) / 100)})`;
}

/** Where the words of a banner or slide stand, when the owner chose it. */
const PLACE: Record<string, string> = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' };

/**
 * The one link of a whole banner or slide: it lies over the words and under the buttons that stop a video or move the slides. The preview has
 * none, as there the words are pressed to write in them. The owner's own CSS for links leaves it out by its `inset-0` (shop-css.ts).
 */
const WholeLink = ({ link, ctx, name }: { link: string | null; ctx: SectionContext; name: string }) => (ctx.preview ? null
  : <ShopLink link={link ?? '/all'} base={ctx.base} className="absolute inset-0 z-[1] rounded-[inherit] focus-visible:!-outline-offset-4"><span className="sr-only">{name}</span></ShopLink>);

function Banner({ s, ctx, first }: SectionProps) {
  const { theme, t, base } = ctx;
  const image = ctx.image(str(s.settings, 'image') ?? theme.banner);
  const style = s.settings.style === 'auto' || !s.settings.style ? theme.layout.hero : s.settings.style;
  const title = str(s.settings, 'heading') ?? theme.headline ?? t(`templates.${theme.template}.headline`);
  const sub = str(s.settings, 'text') ?? theme.subheadline ?? t(`templates.${theme.template}.subheadline`);
  const label = str(s.settings, 'buttonLabel') ?? t('shopNow');
  const link = str(s.settings, 'buttonLink') ?? '/all';
  const whole = s.settings.press === 'all', second = whole ? null : str(s.settings, 'button2Label');
  const height = str(s.settings, 'height') ?? 'medium';
  const center = s.settings.align === 'center';
  const Heading = first ? 'h1' : 'h2';
  const text = (
    <>
      <Heading className={`text-3xl font-semibold leading-tight @2xl:text-5xl ${center ? 'max-w-3xl' : ''} ${css.heading}`} data-field="heading">{title}</Heading>
      {sub && <p data-field="text" className="max-w-xl text-base opacity-80 @2xl:text-lg">{sub}</p>}
    </>
  );
  const buttons = (tone: 'primary' | 'accent') => (
    <div className={`flex flex-wrap gap-3 ${center ? 'justify-center' : ''}`}>
      <Button link={whole ? null : link} base={base} label={label} field="buttonLabel" tone={tone} />
      {second && <Button link={str(s.settings, 'button2Link') ?? '/all'} base={base} label={second} tone="outline" />}
    </div>
  );
  const side = center ? 'items-center text-center' : '';
  const place = PLACE[str(s.settings, 'textPlace') ?? ''];
  const alt = str(s.settings, 'alt') ?? '';
  const even = center || (!!place && place !== PLACE.bottom), strength = num(s.settings, 'overlay', 40);
  const dark = layerOf(s.settings, even ? 'even' : 'below', { even: evenOf(s.settings) }) ?? { background: shade(strength, even) };
  const over = whole && <WholeLink link={link} ctx={ctx} name={title} />;
  if (s.settings.press === 'picture' && image && !str(s.settings, 'backVideo')) {
    const name = alt || title;
    return (
      <section className={`overflow-hidden rounded-[var(--shop-radius)] ${css.round}`}>
        {first && <h1 className="sr-only">{name}</h1>}
        <ShopLink link={link} base={base} className="block focus-visible:!-outline-offset-4"><TwoPictures values={s.settings} ctx={ctx} src={image} alt={name} eager={first} className="block h-auto w-full" /></ShopLink>
      </section>
    );
  }
  // A video is behind the words whatever the style says.
  if ((style === 'full' && image) || str(s.settings, 'backVideo')) return (
    <section className={`relative isolate overflow-hidden rounded-[var(--shop-radius)] ${css.round}`}>
      {image ? <TwoPictures values={s.settings} ctx={ctx} src={image} alt={alt} eager={first} className="absolute inset-0 -z-10 size-full object-cover" /> : <NoCover />}
      <div className="absolute inset-0 -z-10" style={dark} />
      <Film values={s.settings} ctx={ctx} shade={dark} />
      <div style={inkStyle(s)} className={`flex ${PICTURE_HEIGHT[height]} flex-col gap-4 p-6 text-white @2xl:p-10 ${place ?? (center ? 'justify-center' : 'justify-end')} ${side} ${css.inset}${filmRoom(s.settings)}`}>{text}{buttons('primary')}</div>
      {over}
    </section>
  );
  if (style === 'split' && image) return (
    <section className={`${whole ? 'relative ' : ''}grid items-center gap-6 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 ring-1 ring-black/5 @2xl:p-8 @3xl:grid-cols-2 ${BAND_HEIGHT[height]} ${css.round} ${css.inset}`}>
      <div className={`order-2 flex flex-col gap-4 @3xl:order-1 ${side}`}>{text}{buttons('primary')}</div>
      <TwoPictures values={s.settings} ctx={ctx} src={image} alt={alt} eager={first} className={`order-1 w-full rounded-[var(--shop-radius)] object-cover @3xl:order-2 ${height === 'small' ? 'aspect-[16/9]' : 'aspect-[4/3]'}`} />
      {over}
    </section>
  );
  return (
    <section className={`${whole ? 'relative ' : ''}flex flex-col justify-center gap-4 rounded-[var(--shop-radius)] bg-[var(--shop-primary)] p-6 text-[var(--shop-on-primary)] ${height === 'small' ? '@2xl:p-8' : '@2xl:p-10'} ${BAND_HEIGHT[height]} ${side} ${css.round} ${css.inset}`}>
      {text}
      {buttons('accent')}
      {over}
    </section>
  );
}

/** Dark words on a light layer, unless the section's words have a color of their own. */
const inkStyle = (s: ShopSection, even = evenOf(s.settings)) => {
  const ink = s.style?.textColor ? null : inkOver(s.settings, even);
  return ink ? { color: ink } : undefined;
};

/** What a slide says, on its picture or under it. */
function SlideWords({ item, ctx, whole }: { item: FieldValues; ctx: SectionContext; /** All of the slide is the link. */ whole: boolean }) {
  const title = textOr(str(item, 'heading'), ctx, 'heading');
  return (
    <>
      {title && <h2 className={`text-2xl font-semibold @2xl:text-4xl ${css.heading}`}>{title}</h2>}
      {str(item, 'text') && <p className="max-w-xl opacity-90">{str(item, 'text')}</p>}
      {str(item, 'buttonLabel') && <div><Button link={whole ? null : str(item, 'buttonLink') ?? '/all'} base={ctx.base} label={str(item, 'buttonLabel')!} tone="accent" /></div>}
      {whole && <WholeLink link={str(item, 'buttonLink')} ctx={ctx} name={str(item, 'heading') ?? str(item, 'alt') ?? str(item, 'buttonLabel') ?? ctx.t('shopNow')} />}
    </>
  );
}
const wordsBelow = (s: ShopSection): boolean => s.type === 'slideshow' && str(s.settings, 'wordsAt') === 'below';
const SLIDE_GAP: Record<string, string> = { none: 'gap-0!', small: 'gap-1.5!', large: 'gap-6!' };

function Slideshow({ s, ctx }: SectionProps) {
  const slides = rows(s, ctx, (i) => ctx.image(str(i, 'image')) || str(i, 'heading') || str(i, 'backVideo'), 1).map((r) => ({ ...r, src: ctx.image(str(r.item, 'image')) }));
  if (!slides.length) return null;
  // Where one slide fills the row, the row is as wide as the slide: no strip of the ones beside it.
  const row = join(`-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 @2xl:mx-0 @2xl:px-0 ${css.strip}`, SLIDE_GAP[str(s.settings, 'gap') ?? '']);
  const tall = SLIDE_HEIGHT[str(s.settings, 'height') ?? 'medium'];
  const place = PLACE[str(s.settings, 'textPlace') ?? ''] ?? 'justify-end';
  const side = SLIDE_SIDE[str(s.settings, 'align') ?? ''] ?? '';
  const plays = str(s.settings, 'play') === 'on', arrows = str(s.settings, 'arrows') === 'yes';
  const chosen = str(s.settings, 'slideMark'), mark = chosen === 'dots' || chosen === 'count' ? chosen : undefined;
  const moves = slides.length > 1 && (plays || arrows || mark);
  // The buttons lie on the slides' bottom: words that stand there end above them.
  const clear = moves && place === 'justify-end' ? '!pb-[4.5rem]' : '';
  // On a narrow phone many dots beside the pause button take two lines.
  const twoLines = mark === 'dots' && plays && slides.length > 4 && (wordsBelow(s) || place === 'justify-end') && '@max-sm:!pb-[7.25rem]';
  const even = evenOf(s.settings, place === 'justify-end' ? 'tile' : 'slide');
  const layer = layerOf(s.settings, place === 'justify-end' ? 'below' : 'even', { even, fixed: true });
  const whole = s.settings.press === 'all';
  // A picture that says everything itself is the link as it is, without a layer over it.
  const bare = (item: FieldValues) => whole && !ctx.preview && !str(item, 'heading') && !str(item, 'text') && !str(item, 'buttonLabel');
  const all = wordsBelow(s) ? (
    <>
      {slides.map(({ item, index, src }, i) => (
        <div key={i} {...itemAttr(index)} role="group" aria-roledescription="slide" aria-label={`${i + 1} / ${slides.length}`}
          className={join('flex shrink-0 snap-center flex-col gap-4', s.style?.width === 'full' ? 'w-full' : 'w-[88%] @2xl:w-full', moves && 'pb-[4.5rem]', twoLines, whole && 'relative')}>
          {str(item, 'backVideo') ? (
            <span className={`relative isolate block ${tall} overflow-hidden rounded-[var(--shop-radius)] ${css.round}`}>
              {src ? <TwoPictures values={item} ctx={ctx} src={src} alt={str(item, 'alt') ?? ''} className="absolute inset-0 -z-10 size-full object-cover" /> : <NoCover />}
              <Film values={item} ctx={ctx} shade={{}} />
            </span>
          ) : src ? <span className={`relative block ${tall} overflow-hidden rounded-[var(--shop-radius)] ${css.round}`}><TwoPictures values={item} ctx={ctx} src={src} alt={str(item, 'alt') ?? ''} className="absolute inset-0 size-full object-cover" /></span>
            : <Picture src={null} preview={ctx.preview} className={`w-full rounded-[var(--shop-radius)] ${tall} ${css.round}`} />}
          <div className={join('flex flex-col gap-3', css.inset, side)}><SlideWords item={item} ctx={ctx} whole={whole} /></div>
        </div>
      ))}
    </>
  ) : (
    <>
      {slides.map(({ item, index, src }, i) => {
        const film = !!str(item, 'backVideo');
        // A slide can have a layer of its own strength.
        const mine = num(item, 'slideShade', 0);
        const values = mine ? { ...s.settings, overlay: mine } : s.settings;
        const own = mine ? layerOf(values, place === 'justify-end' ? 'below' : 'even', { even: evenOf(values, place === 'justify-end' ? 'tile' : 'slide'), fixed: true }) : layer;
        return (
          <div key={i} {...itemAttr(index)} role="group" aria-roledescription="slide" aria-label={`${i + 1} / ${slides.length}`}
            className={`relative isolate flex ${tall} w-[88%] shrink-0 snap-center flex-col ${place} gap-3 overflow-hidden rounded-[var(--shop-radius)] bg-[var(--shop-primary)] p-6 @2xl:w-full @2xl:p-10 ${src || film ? 'text-white' : 'text-[var(--shop-on-primary)]'} ${css.round} ${css.slide} ${side} ${clear}${twoLines ? ` ${twoLines}` : ''}${film ? ` ${css.filmed}` : ''}`} style={src ? inkStyle(s, even) : undefined}>
            {src ? <TwoPictures values={item} ctx={ctx} src={src} alt={str(item, 'alt') ?? ''} className="absolute inset-0 -z-10 size-full object-cover" /> : film && <NoCover />}
            {(src || film) && !bare(item) && (own ? <div className="absolute inset-0 -z-10" style={own} /> : <div className={`absolute inset-0 -z-10 ${place === 'justify-end' ? 'bg-gradient-to-t from-black/70 via-black/25 to-transparent' : 'bg-black/60'}`} />)}
            {film && <Film values={item} ctx={ctx} shade={bare(item) ? {} : own ?? { background: place === 'justify-end' ? 'linear-gradient(to top, rgb(0 0 0 / 0.7), rgb(0 0 0 / 0.25), transparent)' : 'rgb(0 0 0 / 0.6)' }} />}
            <SlideWords item={item} ctx={ctx} whole={whole} />
          </div>
        );
      })}
    </>
  );
  if (!moves) return <section aria-roledescription="carousel" className={row}>{all}</section>;
  return (
    <SlideShow className={row} seconds={plays ? num(s.settings, 'seconds', 5) : null} arrows={arrows} mark={mark} total={slides.length} preview={ctx.preview}
      labels={{ previous: ctx.t('slider.back'), next: ctx.t('slider.on'), play: ctx.t('promo.play'), pause: ctx.t('promo.pause'), slides: slides.map((_, i) => ctx.t('slider.slide', { n: i + 1 })) }}>{all}</SlideShow>
  );
}
const SLIDE_HEIGHT: Record<string, string> = {
  medium: 'min-h-[300px] @2xl:min-h-[420px]', small: 'min-h-[220px] @2xl:min-h-[300px]', large: 'min-h-[420px] @2xl:min-h-[600px]', screen: 'min-h-[min(calc(100svh-8rem),860px)]',
};
const SLIDE_SIDE: Record<string, string> = { center: 'items-center text-center', right: 'items-end text-right' };

/** Categories the owner chose, each with a picture of its own: as tiles with the name on them, as circles, or as small buttons. */
function OwnCategories({ s, ctx, look }: SectionProps & { look: string }) {
  const id = `shop-${s.id}`;
  const items = rows(s, ctx, (i) => ctx.tree.some((c) => c.id === str(i, 'category')), 0);
  if (!items.length) return null;
  const title = str(s.settings, 'title') ?? ctx.t('categories');
  const chips = look === 'chips', round = look === 'round';
  const layer = layerOf(s.settings, 'below', { even: evenOf(s.settings), fixed: true });
  const cards = items.map(({ item, index }, i) => {
    const category = ctx.tree.find((c) => c.id === str(item, 'category'));
    const name = category?.name ?? ctx.categories.find((c) => c.id === category?.id)?.name ?? ctx.t('sample.collection');
    const src = ctx.image(str(item, 'image'));
    const words = <span className={chips ? '' : round ? 'font-semibold group-hover:underline' : 'p-4 font-semibold'}>{name}</span>;
    const inside = chips ? words : round ? (
      <><Picture src={src} preview sizes="(min-width: 768px) 25vw, 50vw" className="aspect-square w-full rounded-full" />{words}</>
    ) : (
      <>
        {src && <Img src={src} sizes="(min-width: 768px) 25vw, 50vw" className="absolute inset-0 -z-10 size-full object-cover transition duration-500 group-hover:scale-[1.03]" />}
        {src && (layer ? <span aria-hidden className="absolute inset-0 -z-10" style={layer} /> : <span aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />)}
        {words}
      </>
    );
    const className = chips ? 'inline-flex h-11 shrink-0 items-center rounded-full border border-black/15 bg-[var(--shop-surface)] px-4 text-sm hover:border-black/40'
      : round ? 'group flex flex-col items-center gap-3 text-center'
        : `group relative isolate flex aspect-[4/3] items-end overflow-hidden rounded-[var(--shop-radius)] ${src ? 'text-white' : 'bg-[var(--shop-accent)] text-[var(--shop-on-accent)]'}`;
    return (
      <div key={i} {...itemAttr(index)} className={chips ? 'shrink-0' : undefined}>
        {category ? <Link href={categoryPath(ctx.handle, category)} className={className} style={src && !chips && !round ? inkStyle(s) : undefined}>{inside}</Link> : <span className={className}>{inside}</span>}
      </div>
    );
  });
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <Title id={id} field="title">{title}</Title>
      {chips ? <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">{cards}</div>
        : <FinerRows values={s.settings} ctx={ctx} label={title} gap="gap-3 @3xl:gap-4" usual={`grid gap-3 @3xl:gap-4 ${round ? 'grid-cols-3 @3xl:grid-cols-5' : 'grid-cols-2 @3xl:grid-cols-4'}`} usualColumns={4}>{cards}</FinerRows>}
    </section>
  );
}

function Categories({ s, ctx }: SectionProps) {
  const own = str(s.settings, 'categoryLook') ?? 'theme';
  const look = own === 'theme' ? ctx.theme.layout.categories : own;
  if (s.items.length) return <OwnCategories s={s} ctx={ctx} look={look} />;
  if (!ctx.categories.length) return <Empty ctx={ctx} />;
  const id = `shop-${s.id}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <Title id={id} field="title">{str(s.settings, 'title') ?? ctx.t('categories')}</Title>
      {look !== 'chips' ? (
        <div className="grid grid-cols-2 gap-3 @2xl:grid-cols-3 @5xl:grid-cols-4">
          {ctx.categories.map((c) => (
            <Link key={c.id} href={categoryPath(ctx.handle, c)}
              className="flex min-h-20 items-end rounded-[var(--shop-radius)] bg-[var(--shop-accent)] p-4 font-semibold text-[var(--shop-on-accent)] hover:opacity-90">
              {c.name}
            </Link>
          ))}
        </div>
      ) : (
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
          {ctx.categories.map((c) => (
            <Link key={c.id} href={categoryPath(ctx.handle, c)}
              className="inline-flex h-11 shrink-0 items-center rounded-full border border-black/15 bg-[var(--shop-surface)] px-4 text-sm hover:border-black/40">
              {c.name}
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

/** A section's product cards, laid out as its own settings say. */
const Cards = ({ s, ctx, products, label }: SectionProps & { products: PublicProduct[]; label: string }) => <ProductCards values={s.settings} ctx={ctx} products={products} label={label} />;

/** The link of a list to all of its products, as the shop has it (design.viewAll). */
const VIEW_ALL = {
  link: 'text-sm font-medium underline',
  main: 'inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 py-2 text-sm font-semibold text-[var(--shop-on-primary)]',
  second: 'inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-5 py-2 text-sm font-semibold text-[var(--shop-primary)]',
};

function Products({ s, ctx }: SectionProps) {
  const collectionId = str(s.settings, 'collection');
  const collection = collectionId ? ctx.collections?.[collectionId] ?? null : null;
  // A collection that is gone or not published shows nothing, never the category behind it.
  const category = collectionId ? null : str(s.settings, 'category');
  const limit = typeof s.settings.limit === 'number' ? s.settings.limit : 4;
  const products = collectionId
    ? pickCollectionProducts(ctx.products, collection?.productIds ?? [], limit)
    : pickProducts(ctx.products, s.settings, categoryTree(ctx.tree), ctx.newest);
  const categoryName = category ? ctx.tree.find((c) => c.id === category)?.name ?? ctx.categories.find((c) => c.id === category)?.name : null;
  const title = str(s.settings, 'title') ?? collection?.title ?? categoryName ?? ctx.t('featured');
  const viewAll = collection ? `${ctx.base}/collections/${collection.slug}` : category ? categoryPath(ctx.handle, ctx.tree.find((c) => c.id === category) ?? ctx.categories.find((c) => c.id === category) ?? { id: category }) : `${ctx.base}/all`;
  const id = `shop-${s.id}`, all = ctx.theme.design?.viewAll ?? {};
  const link = <Link href={viewAll} className={`${VIEW_ALL[all.look ?? 'link']}${all.look || !all.place ? '' : ' inline-flex min-h-11 items-center'}`}>{all.label ?? ctx.t('viewAll')}</Link>;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className={`flex ${all.look && !all.place ? 'flex-wrap items-center' : 'items-baseline'} justify-between gap-3`}>
        <Title id={id} field="title">{title}</Title>
        {all.place !== 'under' && link}
      </div>
      {products.length === 0 ? <p className="opacity-70">{ctx.t('noProducts')}</p>
        : s.type === 'product_grid' && ctx.image(str(s.settings, 'promoImage')) ? <PromoProducts s={s} ctx={ctx} products={products} label={title} image={ctx.image(str(s.settings, 'promoImage'))!} />
          : <Cards s={s} ctx={ctx} products={products} label={title} />}
      {all.place === 'under' && <div className="mt-2 flex justify-center">{link}</div>}
    </section>
  );
}

/** The picture's share of the width, when it is not half. */
const SHARE: Record<string, string> = {
  'small left': '@3xl:grid-cols-[2fr_3fr]', 'small right': '@3xl:grid-cols-[3fr_2fr]', 'large left': '@3xl:grid-cols-[3fr_2fr]', 'large right': '@3xl:grid-cols-[2fr_3fr]',
};

/** The picture's height, when that is chosen instead of its shape. */
const PICTURE_TALL: Record<string, string> = {
  small: 'h-[220px] @3xl:h-[300px]', medium: 'h-[300px] @3xl:h-[460px]', large: 'h-[420px] @3xl:h-[620px]', screen: 'h-[min(calc(100svh-8rem),860px)]',
};
/** A picture that runs to the screen's edge: on its own side, and on both where it stands above the words. `--edge` is the room there. */
const EDGE = { full: '[--edge:var(--inset)]', page: '[--edge:max(1rem,calc(50cqw-var(--shop-width,72rem)/2+1rem))]' } as const;
const AT_EDGE = 'rounded-none! max-w-none! @max-3xl:mx-[calc(-1*var(--edge))] @max-3xl:w-[calc(100%+2*var(--edge))]! @3xl:w-[calc(100%+var(--edge))]!';

function ImageText({ s, ctx }: SectionProps) {
  const src = ctx.image(str(s.settings, 'image'));
  const title = textOr(str(s.settings, 'heading'), ctx, 'heading');
  const body = textOr(str(s.settings, 'text'), ctx, 'text');
  if (!src && !title && !body) return null;
  const right = s.settings.imageSide === 'right';
  const edge = str(s.settings, 'toEdge') === 'yes' && reachesEdge(s.style);
  return (
    <section className={join(`grid items-center gap-6 ${SHARE[`${str(s.settings, 'imageShare') ?? 'half'} ${right ? 'right' : 'left'}`] ?? '@3xl:grid-cols-2'}`, edge && EDGE[s.style?.width === 'full' ? 'full' : 'page'])}>
      <Picture src={src} alt={str(s.settings, 'alt') ?? ''} preview={ctx.preview} className={join(`${PICTURE_TALL[str(s.settings, 'pictureTall') ?? ''] ?? shapeClass(s.settings, 'aspect-[4/3]', !src)} w-full rounded-[var(--shop-radius)] ${right ? '@3xl:order-2' : ''} ${focusClass(s.settings)}`.trimEnd(),
        edge && `${AT_EDGE} ${right ? '@3xl:mr-[calc(-1*var(--edge))]' : '@3xl:ml-[calc(-1*var(--edge))]'}`)} />
      <div className="flex flex-col gap-3">
        {title && <Title>{title}</Title>}
        {body && <RichText text={body} base={ctx.base} className="opacity-80" />}
        {str(s.settings, 'buttonLabel') && <div><Button link={str(s.settings, 'buttonLink') ?? '/all'} base={ctx.base} label={str(s.settings, 'buttonLabel')!} /></div>}
      </div>
    </section>
  );
}

function Testimonials({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'quote'), 3);
  if (!items.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <Title field="title">{str(s.settings, 'title') ?? ctx.t('testimonials')}</Title>
      <FinerRows values={s.settings} ctx={ctx} label={str(s.settings, 'title') ?? ctx.t('testimonials')} words gap="gap-3" usual="grid gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3" usualColumns={3}>
        {items.map(({ item, index }, i) => {
          const stars = num(item, 'stars', 0);
          const name = textOr(str(item, 'name'), ctx, 'name');
          const face = ctx.image(str(item, 'image'));
          return (
            <figure key={i} {...itemAttr(index)} className="flex flex-col gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 ring-1 ring-black/5">
              {stars > 0 && <p className="text-lg"><Stars value={stars} label={ctx.t('reviews.stars', { rating: stars })} look={ctx.theme.layout.look?.stars} /></p>}
              <blockquote className="whitespace-pre-line before:content-['“'] after:content-['”']">{textOr(str(item, 'quote'), ctx, 'quote')}</blockquote>
              {face
                ? <figcaption className="mt-auto flex items-center gap-3 text-sm font-semibold text-[var(--shop-primary)]"><Img src={face} sizes="48px" className="size-12 shrink-0 rounded-full object-cover" />{name && <span>{name}</span>}</figcaption>
                : name && <figcaption className="text-sm font-semibold text-[var(--shop-primary)]">{name}</figcaption>}
            </figure>
          );
        })}
      </FinerRows>
    </section>
  );
}

export function FaqList({ items, base, arrow = false, firstOpen }: { items: Array<{ question: string; answer: string; index?: number | null; icon?: string | null }>; base: string; arrow?: boolean; firstOpen?: boolean }) {
  return (
    <div className="divide-y divide-black/10 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] ring-1 ring-black/5">
      {items.map((item, i) => (
        <details key={i} {...itemAttr(item.index ?? null)} open={(firstOpen && i === 0) || undefined} className="group p-4">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 font-medium">
            {item.icon && item.icon !== 'none' ? <span className="flex min-w-0 items-center gap-3"><FoldIcon name={item.icon} /><span>{item.question}</span></span> : <span>{item.question}</span>}<FoldSign arrow={arrow} />
          </summary>
          <RichText text={item.answer} base={base} name="answer" className="mt-2 opacity-80" />
        </details>
      ))}
    </div>
  );
}

function Faq({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'question') && str(i, 'answer'), 3)
    .map(({ item, index }) => ({ index, icon: str(item, 'foldIcon'), question: textOr(str(item, 'question'), ctx, 'question')!, answer: textOr(str(item, 'answer'), ctx, 'answer')! }));
  if (!items.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <Title field="title">{str(s.settings, 'title') ?? ctx.t('faqTitle')}</Title>
      <FaqList items={items} base={ctx.base} arrow={str(s.settings, 'foldSign') === 'arrow'} firstOpen={str(s.settings, 'firstOpen') === 'yes'} />
    </section>
  );
}

function Video({ s, ctx }: SectionProps) {
  const url = str(s.settings, 'video');
  if (!url) return <Empty ctx={ctx} blocks={1} />;
  const yt = youtubeId(url), words = str(s.settings, 'videoWords');
  return (
    <section className="flex flex-col gap-3">
      {str(s.settings, 'title') && <div className={`${css.inset} ${css.above}`}><Title>{str(s.settings, 'title')}</Title></div>}
      {yt ? (
        // YouTube cannot be embedded (the app's CSP allows no outside frames): a poster that opens the video.
        <a href={`https://www.youtube.com/watch?v=${yt}`} target="_blank" rel="noopener noreferrer"
          className={`relative block aspect-video overflow-hidden rounded-[var(--shop-radius)] bg-black ${css.round}`} aria-label={`${words ? `${words}. ` : ''}${ctx.t('playOnYouTube')}`}>
          <Img src={ctx.image(str(s.settings, 'cover')) ?? `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`} className="size-full object-cover opacity-90" />
          <span className="absolute inset-0 grid place-items-center">
            <span className="flex h-14 items-center gap-2 rounded-full bg-black/75 px-5 text-sm font-semibold text-white">
              <Play className="size-5" aria-hidden />{ctx.t('playOnYouTube')}
            </span>
          </span>
        </a>
      ) : (
        <video src={url} controls preload="metadata" playsInline {...playerOf(s.settings, ctx)} className={`aspect-video w-full rounded-[var(--shop-radius)] bg-black ${css.round}${videoFit(s.settings)}`} />
      )}
      {str(s.settings, 'caption') && <p className={`text-sm opacity-70 ${css.inset} ${css.below}`}>{str(s.settings, 'caption')}</p>}
    </section>
  );
}

function Text({ s, ctx }: SectionProps) {
  const title = textOr(str(s.settings, 'heading'), ctx, 'heading');
  const body = textOr(str(s.settings, 'text'), ctx, 'text');
  if (!title && !body) return null;
  return (
    <section className={`mx-auto flex max-w-3xl flex-col gap-3 ${s.settings.align === 'center' ? 'items-center text-center' : ''}`}>
      {title && <Title>{title}</Title>}
      {body && <RichText text={body} base={ctx.base} className="opacity-80" />}
    </section>
  );
}

function Announcement({ s, ctx }: SectionProps) {
  const message = textOr(str(s.settings, 'text'), ctx, 'text');
  if (!message) return null;
  return (
    <ShopLink link={str(s.settings, 'link')} base={ctx.base}
      className={`block rounded-[var(--shop-radius)] bg-[var(--shop-accent)] px-4 py-3 text-center text-sm font-semibold text-[var(--shop-on-accent)] ${css.round}`}>
      {message}
    </ShopLink>
  );
}

function WhatsApp({ s, ctx }: SectionProps) {
  if (!ctx.whatsappPhone) return <Empty ctx={ctx} />;
  const message = str(s.settings, 'message');
  const href = `https://wa.me/${ctx.whatsappPhone}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
  return (
    <section className={`flex flex-col items-start gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-6 ring-1 ring-black/5 @2xl:flex-row @2xl:items-center @2xl:justify-between ${css.panel}`}>
      <div>
        <Title field="heading">{str(s.settings, 'heading') ?? ctx.t('whatsappHeading')}</Title>
        <p data-field="text" className="mt-1 opacity-80">{str(s.settings, 'text') ?? ctx.t('whatsappText')}</p>
      </div>
      <a href={href} target="_blank" rel="noopener noreferrer"
        className="inline-flex h-12 shrink-0 items-center rounded-[var(--shop-button-radius)] bg-[#25d366] px-6 font-semibold text-black">
        <span data-field="buttonLabel">{str(s.settings, 'buttonLabel') ?? ctx.t('chatOnWhatsApp')}</span>
      </a>
    </section>
  );
}

/** Whether an ISO moment has passed (kept out of render bodies). */
const isPast = (iso: string) => Date.parse(iso) <= Date.now();

function Offer({ s, ctx }: SectionProps) {
  const endsAt = str(s.settings, 'endsAt');
  const title = str(s.settings, 'heading');
  if (!endsAt || !title) return <Empty ctx={ctx} blocks={1} />;
  if (isPast(endsAt)) return ctx.preview ? <p className="rounded-[var(--shop-radius)] border border-dashed border-black/20 p-6 text-center text-sm opacity-70">{ctx.t('offer.ended')}</p> : null;
  const label = str(s.settings, 'buttonLabel');
  return (
    <OfferCountdown endsAt={endsAt} className={`flex flex-col items-start rounded-[var(--shop-radius)] bg-[var(--shop-primary)] p-6 text-[var(--shop-on-primary)] @2xl:p-10 ${css.round} ${css.inset}`}
      labels={{ endsIn: ctx.t('offer.endsIn'), days: ctx.t('offer.days'), hours: ctx.t('offer.hours'), minutes: ctx.t('offer.minutes'), seconds: ctx.t('offer.seconds') }}
      after={label ? <div className="mt-5"><Button link={str(s.settings, 'buttonLink') ?? '/all'} base={ctx.base} label={label} tone="accent" /></div> : null}>
      <p className="text-xs font-semibold uppercase tracking-wide opacity-90">{ctx.t('offer.endsIn')}</p>
      <h2 className={`mt-1 text-2xl font-semibold @2xl:text-4xl ${css.heading}`}>{title}</h2>
      {str(s.settings, 'text') && <p className="mt-2 max-w-xl opacity-90">{str(s.settings, 'text')}</p>}
    </OfferCountdown>
  );
}

function TrustBadges({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'text'), 4);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <ul className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        {items.map(({ item, index }, i) => {
          const Icon = TRUST_ICON[item.icon as TrustIcon] ?? TRUST_ICON.truck, own = ctx.image(str(item, 'image'));
          return (
            <li key={i} {...itemAttr(index)} className="flex items-center gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 ring-1 ring-black/5">
              {own ? <Img src={own} sizes="40px" className="size-10 shrink-0 object-contain" /> : <Icon className="size-6 shrink-0 text-[var(--shop-primary)]" aria-hidden />}
              <span className="text-sm font-medium">{textOr(str(item, 'text'), ctx, 'text')}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function LogoStrip({ s, ctx }: SectionProps) {
  const logos = rows(s, ctx, (i) => ctx.image(str(i, 'image')), 5);
  if (!logos.length) return null;
  const title = str(s.settings, 'title');
  return (
    <section className="flex flex-col items-center gap-4">
      {title && <Title>{title}</Title>}
      {str(s.settings, 'view') === 'slider' ? (
        <div className="w-full">
          <ShopSlider columns={5} label={title ?? ctx.t('slider.brands')} labels={{ previous: ctx.t('slider.back'), next: ctx.t('slider.on') }}>
            {logos.map(({ item, index }, i) => {
              const src = ctx.image(str(item, 'image'));
              return (
                <div key={i} {...itemAttr(index)} className="grid min-h-14 place-items-center">
                  {src ? <Img src={src} alt={str(item, 'name') ?? ''} className="h-10 w-auto max-w-[140px] object-contain opacity-80 @2xl:h-12" /> : <Picture src={null} preview={ctx.preview} className="h-12 w-28 rounded-[var(--shop-radius)]" />}
                </div>
              );
            })}
          </ShopSlider>
        </div>
      ) : <ul className="flex flex-wrap items-center justify-center gap-x-8 gap-y-4">
        {logos.map(({ item, index }, i) => {
          const src = ctx.image(str(item, 'image'));
          return (
            <li key={i} {...itemAttr(index)}>
              {src ? <Img src={src} alt={str(item, 'name') ?? ''} className="h-10 w-auto max-w-[140px] object-contain opacity-80 @2xl:h-12" /> : <Picture src={null} preview={ctx.preview} className="h-12 w-28 rounded-[var(--shop-radius)]" />}
            </li>
          );
        })}
      </ul>}
    </section>
  );
}

const GALLERY_GAP: Record<string, string> = { none: 'gap-0', small: 'gap-1', large: 'gap-4 @3xl:gap-6' };

function Gallery({ s, ctx }: SectionProps) {
  const gap = GALLERY_GAP[str(s.settings, 'gap') ?? ''] ?? 'gap-2';
  const pictures = rows(s, ctx, (i) => ctx.image(str(i, 'image')), 4);
  if (!pictures.length) return null;
  const title = str(s.settings, 'title');
  if (str(s.settings, 'arrange') === 'bento') return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <Bento gap={gap}>
        {pictures.map(({ item, index }, i) => ({
          key: i,
          index,
          node: (
            <ShopLink link={str(item, 'link')} base={ctx.base} className="block size-full">
              <Picture src={ctx.image(str(item, 'image'))} alt={str(item, 'alt') ?? ''} preview={ctx.preview} sizes="(min-width: 1024px) 50vw, 100vw" className="size-full rounded-[var(--shop-radius)]" />
            </ShopLink>
          ),
        }))}
      </Bento>
    </section>
  );
  return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <FinerRows values={s.settings} ctx={ctx} label={title ?? ctx.t('slider.pictures')} titled={!!title} gap={gap} usual={`grid grid-cols-2 ${gap} @2xl:grid-cols-3 @5xl:grid-cols-4`} usualColumns={4}>
        {pictures.map(({ item, index }, i) => (
          <div key={i} {...itemAttr(index)}>
            <ShopLink link={str(item, 'link')} base={ctx.base} className="block">
              <Picture src={ctx.image(str(item, 'image'))} alt={str(item, 'alt') ?? ''} preview={ctx.preview} sizes="(min-width: 1024px) 25vw, 50vw" className={`${shapeClass(s.settings, 'aspect-square', !ctx.image(str(item, 'image')))} w-full rounded-[var(--shop-radius)]`} />
            </ShopLink>
          </div>
        ))}
      </FinerRows>
    </section>
  );
}

function SignUp({ s, ctx }: SectionProps) {
  // No anonymous subscriber list exists, so sign-up opens the shop's WhatsApp chat with "Subscribe" typed in; the buyer sends it.
  if (!ctx.whatsappPhone) return <Empty ctx={ctx} />;
  const href = `https://wa.me/${ctx.whatsappPhone}?text=${encodeURIComponent(ctx.t('signup.message'))}`;
  return (
    <section className={`flex flex-col items-center gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-6 text-center ring-1 ring-black/5 @2xl:p-10 ${css.panel}`}>
      <Title field="heading">{str(s.settings, 'heading') ?? ctx.t('signup.heading')}</Title>
      <p data-field="text" className="max-w-xl opacity-80">{str(s.settings, 'text') ?? ctx.t('signup.text')}</p>
      <a href={href} target="_blank" rel="noopener noreferrer"
        className="inline-flex h-12 items-center gap-2 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 font-semibold text-[var(--shop-on-primary)]">
        <MessageCircle className="size-5" aria-hidden /><span data-field="buttonLabel">{str(s.settings, 'buttonLabel') ?? ctx.t('signup.button')}</span>
      </a>
      <p className="text-xs opacity-70">{ctx.t('signup.note')}</p>
    </section>
  );
}

function BestSellers({ s, ctx }: SectionProps) {
  const limit = typeof s.settings.limit === 'number' ? s.settings.limit : 4;
  // The editor's preview has no sales to rank, so it shows the first products as stand-ins.
  const products = (ctx.preview ? ctx.products : ctx.bestSellers ?? []).slice(0, limit);
  if (!products.length) return ctx.preview ? <Empty ctx={ctx} /> : null;
  const id = `shop-${s.id}`;
  const title = str(s.settings, 'title') ?? ctx.t('bestSellers');
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <Title id={id} field="title">{title}</Title>
      <Cards s={s} ctx={ctx} products={products} label={title} />
    </section>
  );
}

function Recent({ s, ctx }: SectionProps) {
  const labels = cardLabels(ctx.t);
  return (
    <RecentlyViewed handle={ctx.handle} limit={typeof s.settings.limit === 'number' ? s.settings.limit : 4} layout={ctx.theme.layout}
      currency={ctx.currency} locale={ctx.locale} preview={ctx.preview} sample={ctx.preview ? ctx.products : []}
      title={<Title field="title">{str(s.settings, 'title') ?? ctx.t('recentlyViewed')}</Title>}
      labels={{ soldOut: labels.soldOut, from: labels.from, add: labels.add, added: labels.added, sale: ctx.t('card.sale', { percent: '{percent}' }), ...(ctx.theme.layout.look?.card?.button === 'show' && { choose: labels.choose }) }} />
  );
}

const RENDERERS: Record<ShopSectionType, (props: SectionProps) => ReactNode> = {
  announcement: Announcement, banner: Banner, slideshow: Slideshow, categories: Categories, featured_collection: Products,
  product_grid: Products, image_text: ImageText, testimonials: Testimonials, faq: Faq, video: Video, text: Text, whatsapp: WhatsApp,
  offer: Offer, trust_badges: TrustBadges, logo_strip: LogoStrip, gallery: Gallery, signup: SignUp, best_sellers: BestSellers, recently_viewed: Recent,
  columns: Columns, collage: Collage, collection_list: CollectionList, featured_product: FeaturedProduct, stats: Stats, marquee: Marquee,
  before_after: BeforeAfterSection, lookbook: LookbookSection, steps: Steps, contact: Contact, quote: Quote, divider: Divider, blocks: Blocks, shop_reviews: ShopReviewsSection,
  form: FormSection, blog_posts: BlogPosts, quick_order: QuickOrderSection, content_tabs: ContentTabsSection, branches: Branches,
};

/** Sections whose own picture or color runs to the screen's edges at full width; the others get a band behind content of page width. */
const EDGE_TO_EDGE: ReadonlySet<ShopSectionType> = new Set(['banner', 'slideshow', 'marquee', 'video', 'lookbook', 'announcement', 'offer', 'blocks']);
/** "Phone" and "desktop" split where the header folds its menu. The builder's preview dims a section that is hidden at its width, so it can still be picked. */
const SHOWN_ON = {
  all: { shop: '', preview: '' },
  phone: { shop: '@3xl:hidden', preview: '@3xl:opacity-35' },
  desktop: { shop: 'hidden @3xl:block', preview: 'opacity-35 @3xl:opacity-100' },
} as const;

/** Of those, the ones whose own box takes the extra room inside it, and the ones it grows with when the section is made taller. */
const ROOM_INSIDE: ReadonlySet<ShopSectionType> = new Set(['banner', 'slideshow', 'announcement', 'offer', 'blocks']);
const GROWS: ReadonlySet<ShopSectionType> = new Set([...ROOM_INSIDE, 'marquee']);

/** A section that cuts off what is in it at its corners, when it has a search field: only its picture is cut off, at the same corners. */
const UNCUT = {
  shop: 'overflow-visible! [&>section]:rounded-[var(--shop-radius)]! [&>div>section]:rounded-[var(--shop-radius)]!',
  own: 'overflow-visible! [&>section]:rounded-[var(--corner)]! [&>div>section]:rounded-[var(--corner)]!',
} as const;

/** Its search suggestions open over what comes after it, so it is not cut off. */
const opens = (s: ShopSection): boolean => s.type === 'blocks' && hasSearch(s.items);
/** The owner's own CSS for a section, where it is drawn. */
const cssOf = (s: ShopSection, ctx: SectionContext) => (s.style?.css && ctx.ownCss && takesOwnCss(ctx.ownCss, s) ? s.style.css : null);

/**
 * One section with its own colors, space, width and screens. Its scheme or the color behind it only sets the shop's color variables again,
 * so everything inside follows. Its name is for the builder alone.
 */
function SectionBox({ s, ctx, first }: SectionProps) {
  const Render = RENDERERS[s.type];
  const { style } = s;
  const full = style?.width === 'full';
  // A blank section has a box of its own only with a picture behind it; without one it keeps page width on its colors.
  const box = EDGE_TO_EDGE.has(s.type) && (s.type !== 'blocks' || !!ctx.image(str(s.settings, 'image')) || !!str(s.settings, 'backVideo'));
  const bleed = full && box;
  const shown = SHOWN_ON[style?.show ?? 'all'][ctx.preview ? 'preview' : 'shop'];
  const picture = style?.back === 'picture' ? ctx.image(style.backImage ?? null) : null;
  const look = sectionLook(style, ctx.theme.colors, { picture, preview: ctx.preview, full, box, inside: bleed && ROOM_INSIDE.has(s.type) && !wordsBelow(s), design: ctx.theme.design });
  const height = style?.minHeight ? HEIGHT[style.minHeight] : '', layer = look.pictured ? layerOf((style ?? {}) as FieldValues, 'even') : null;
  const body = <Render s={s} ctx={standingOn(ctx, look.on)} first={first} />;
  const sides = style?.roomLeft || style?.roomRight ? { '--room-left': `${style.roomLeft ?? 0}px`, '--room-right': `${style.roomRight ?? 0}px` } as CSSProperties : undefined;
  const search = opens(s), own = cssOf(s, ctx), corner = look.classes.includes(css.cornered);
  const cut = look.classes.includes(css.hug) || (bleed && corner);
  // A shaped edge needs a color or picture of the section's own to cut; search suggestions are never cut off.
  const shaped = !search && (look.painted || look.pictured || bleed) ? edgeClip(style) : undefined;
  return (
    // The header lies over a page's first [data-section] (shop-frame.module.css), which one for some visitors never is. The builder needs the id.
    <div id={style?.anchor ? anchorId(style.anchor) : undefined} data-section={s.visitors && !ctx.preview ? undefined : s.id} data-space={style?.space} data-phone-space={style?.phoneSpace} data-motion={style?.motion}
      data-inner={style?.inner} data-headings={style?.headings} style={shaped ? { ...look.style, ...shaped } : look.style}
      className={join(css.section, look.painted && css.painted, full && css.full, bleed && css.bleed, full && (look.painted || bleed) && css.flush, style?.width === 'narrow' && css.slim, shown, style?.breaks === 'balance' && '[&_:is(h1,h2,h3)]:text-balance', style?.titles === 'center' && finer.centered, ...look.classes, search && RAISED, search && cut && UNCUT[corner ? 'own' : 'shop'],
        // Nothing the owner's CSS does reaches over what is around the section.
        own && `${ownCssClass(s.id, own)} isolate overflow-clip!`)}>
      {look.pictured && (
        <div aria-hidden className={css.backing}>
          <Picture src={picture} preview={ctx.preview} className={join('absolute inset-0 size-full', picture && style?.backMove === 'zoom' && css.closer, picture && style?.backFit === 'whole' && 'object-contain!', focusClass({ focus: style?.backFocus ?? null }))} />
          {picture && (layer ? <div className="absolute inset-0" style={layer} /> : <div className="absolute inset-0 bg-black" style={{ opacity: (style?.overlay ?? 40) / 100 }} />)}
        </div>
      )}
      {/* Room as deep as a shaped edge; a picture that fills the section is cut itself. */}
      {shaped && !bleed && edgeRoom(style?.edgeTop) > 0 && <span aria-hidden className={css.edgeRoom} />}
      {height || look.pictured || (style?.inner && !full) || sides
        ? <div style={sides} className={join(css.inner, sides && finer.room, height && `grid grid-cols-1 ${height}`, height && (box && GROWS.has(s.type) ? css.grows : 'items-center'))}>{body}</div>
        : body}
      {shaped && !bleed && edgeRoom(style?.edgeBottom) > 0 && <span aria-hidden className={css.edgeRoom} />}
    </div>
  );
}

/** Sections that can carry the page's main heading: those that are there at every width and for everyone. */
const LEADS = (s: ShopSection) => (s.style?.show ?? 'all') === 'all' && !s.visitors && (s.type === 'banner' || (s.type === 'blocks' && s.items.some(isMainHeading)));

/** `under`: below another page's main content, which already has its h1. `title`: the h1 for screen readers and search when no section has one. */
export function ShopSectionsView({ sections, ctx, under = false, title }: { sections: ShopSection[]; ctx: SectionContext; under?: boolean; title?: string }) {
  const visible = sections.filter((s) => !s.hidden && (ctx.now === undefined || showsAt(s, ctx.now)));
  const lead = under ? undefined : visible.find(LEADS)?.id;
  const { spacing, motion } = ctx.theme.style;
  const own = visible.flatMap((s) => { const text = cssOf(s, ctx); return (text && drawOwnCss(s.id, text)) || []; }).join('\n');
  const box = (s: ShopSection) => <SectionBox key={s.id} s={s} ctx={ctx} first={s.id === lead} />;
  return (
    <>
      {own && <style>{own}</style>}
      {!under && !lead && title && <h1 className="sr-only">{title}</h1>}
      <div data-spacing={spacing} data-preview={ctx.preview || undefined} className={`${css.sections} ${motion === 'fade' ? css.fade : ''}`}>
        {/* The builder shows them all. */}
        {!ctx.preview && visible.some((s) => s.visitors)
          ? <VisitorSections handle={ctx.handle} words={ctx.visitorWords ?? []} parts={visible.map((s) => ({ id: s.id, visitors: s.visitors, node: box(s) }))} />
          : visible.map(box)}
      </div>
    </>
  );
}
