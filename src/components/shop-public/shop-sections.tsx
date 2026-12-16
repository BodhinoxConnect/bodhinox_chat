/**
 * The shop's home page sections (store plan Phase 2), drawn from the
 * validated content in shop-sections.ts. Pure and shared: the public home
 * page renders it on the server, and the theme editor's live preview renders
 * the same components in the browser with the draft. Text is rendered by
 * React (escaped); images are our media route or the shop's https URL; links
 * are fixed shop paths or https URLs (ShopLink).
 */
import type { CSSProperties, ReactNode } from 'react';
import Link from 'next/link';
import { MessageCircle, Play } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { categoryPath } from '@/lib/commerce/shop-paths';
import { categoryTree, pickCollectionProducts, pickProducts, youtubeId, type ShopSection, type ShopSectionType, type TrustIcon } from '@/lib/commerce/shop-sections';
import { colorCssVars, schemeColors } from '@/lib/commerce/shop-templates';
import { OfferCountdown } from './offer-countdown';
import { cardLabels, ProductCard, ProductGrid } from './product-card';
import { Stars } from './product-reviews';
import { RichText } from './rich-text';
import { RecentlyViewed } from './recently-viewed';
import { Button, Empty, Img, itemAttr, num, Picture, rows, str, textOr, Title, type SectionContext, type SectionProps } from './section-kit';
import { BeforeAfterSection, Collage, CollectionList, Columns, Contact, Divider, FeaturedProduct, LookbookSection, Marquee, Quote, Stats, Steps } from './shop-sections-more';
import { ShopLink } from './shop-link';
import { Blocks, isMainHeading } from './shop-section-blocks';
import { ShopSlider } from './shop-slider';
import { TRUST_ICON } from './trust-icons';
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

function Banner({ s, ctx, first }: SectionProps) {
  const { theme, t, base } = ctx;
  const image = ctx.image(str(s.settings, 'image') ?? theme.banner);
  const style = s.settings.style === 'auto' || !s.settings.style ? theme.layout.hero : s.settings.style;
  const title = str(s.settings, 'heading') ?? theme.headline ?? t(`templates.${theme.template}.headline`);
  const sub = str(s.settings, 'text') ?? theme.subheadline ?? t(`templates.${theme.template}.subheadline`);
  const label = str(s.settings, 'buttonLabel') ?? t('shopNow');
  const link = str(s.settings, 'buttonLink') ?? '/all';
  const second = str(s.settings, 'button2Label');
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
      <Button link={link} base={base} label={label} field="buttonLabel" tone={tone} />
      {second && <Button link={str(s.settings, 'button2Link') ?? '/all'} base={base} label={second} tone="outline" />}
    </div>
  );
  const side = center ? 'items-center text-center' : '';
  const alt = str(s.settings, 'alt') ?? '';
  if (style === 'full' && image) return (
    <section className={`relative isolate overflow-hidden rounded-[var(--shop-radius)] ${css.round}`}>
      <Img src={image} alt={alt} eager={first} className="absolute inset-0 -z-10 size-full object-cover" />
      <div className="absolute inset-0 -z-10" style={{ background: shade(num(s.settings, 'overlay', 40), center) }} />
      <div className={`flex ${PICTURE_HEIGHT[height]} flex-col gap-4 p-6 text-white @2xl:p-10 ${center ? 'justify-center' : 'justify-end'} ${side} ${css.inset}`}>{text}{buttons('primary')}</div>
    </section>
  );
  if (style === 'split' && image) return (
    <section className={`grid items-center gap-6 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 ring-1 ring-black/5 @2xl:p-8 @3xl:grid-cols-2 ${BAND_HEIGHT[height]} ${css.round} ${css.inset}`}>
      <div className={`order-2 flex flex-col gap-4 @3xl:order-1 ${side}`}>{text}{buttons('primary')}</div>
      <Img src={image} alt={alt} eager={first} className={`order-1 w-full rounded-[var(--shop-radius)] object-cover @3xl:order-2 ${height === 'small' ? 'aspect-[16/9]' : 'aspect-[4/3]'}`} />
    </section>
  );
  return (
    <section className={`flex flex-col justify-center gap-4 rounded-[var(--shop-radius)] bg-[var(--shop-primary)] p-6 text-[var(--shop-on-primary)] ${height === 'small' ? '@2xl:p-8' : '@2xl:p-10'} ${BAND_HEIGHT[height]} ${side} ${css.round} ${css.inset}`}>
      {text}
      {buttons('accent')}
    </section>
  );
}

function Slideshow({ s, ctx }: SectionProps) {
  const slides = rows(s, ctx, (i) => ctx.image(str(i, 'image')) || str(i, 'heading'), 1).map((r) => ({ ...r, src: ctx.image(str(r.item, 'image')) }));
  if (!slides.length) return null;
  return (
    <section aria-roledescription="carousel" className={`-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 ${css.strip}`}>
      {slides.map(({ item, index, src }, i) => (
        <div key={i} {...itemAttr(index)} role="group" aria-roledescription="slide" aria-label={`${i + 1} / ${slides.length}`}
          className={`relative isolate flex min-h-[300px] w-[88%] shrink-0 snap-center flex-col justify-end gap-3 overflow-hidden rounded-[var(--shop-radius)] bg-[var(--shop-primary)] p-6 @2xl:min-h-[420px] @2xl:w-full @2xl:p-10 ${src ? 'text-white' : 'text-[var(--shop-on-primary)]'} ${css.round} ${css.slide}`}>
          {src && <Img src={src} alt={str(item, 'alt') ?? ''} className="absolute inset-0 -z-10 size-full object-cover" />}
          {src && <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black/70 via-black/25 to-transparent" />}
          {textOr(str(item, 'heading'), ctx, 'heading') && <h2 className={`text-2xl font-semibold @2xl:text-4xl ${css.heading}`}>{textOr(str(item, 'heading'), ctx, 'heading')}</h2>}
          {str(item, 'text') && <p className="max-w-xl opacity-90">{str(item, 'text')}</p>}
          {str(item, 'buttonLabel') && <div><Button link={str(item, 'buttonLink') ?? '/all'} base={ctx.base} label={str(item, 'buttonLabel')!} tone="accent" /></div>}
        </div>
      ))}
    </section>
  );
}

function Categories({ s, ctx }: SectionProps) {
  if (!ctx.categories.length) return <Empty ctx={ctx} />;
  const id = `shop-${s.id}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <Title id={id} field="title">{str(s.settings, 'title') ?? ctx.t('categories')}</Title>
      {ctx.theme.layout.categories === 'tiles' ? (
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

/** A section's product cards: in a grid or a slider, with the theme's number of columns or the section's own. */
function Cards({ s, ctx, products, label }: SectionProps & { products: PublicProduct[]; label: string }) {
  const own = Number(str(s.settings, 'columns'));
  const columns = own >= 2 && own <= 5 ? own as 2 | 3 | 4 | 5 : ctx.theme.layout.columns;
  const cards = products.map((p) => <ProductCard key={p.id} handle={ctx.handle} product={p} currency={ctx.currency} layout={ctx.theme.layout} locale={ctx.locale} labels={cardLabels(ctx.t)} />);
  return s.settings.view === 'slider'
    ? <ShopSlider columns={columns} label={label} labels={{ previous: ctx.t('slider.previous'), next: ctx.t('slider.next') }}>{cards}</ShopSlider>
    : <ProductGrid columns={columns}>{cards}</ProductGrid>;
}

function Products({ s, ctx }: SectionProps) {
  const collectionId = str(s.settings, 'collection');
  const collection = collectionId ? ctx.collections?.[collectionId] ?? null : null;
  // A collection that is gone or not published shows nothing, never the category behind it.
  const category = collectionId ? null : str(s.settings, 'category');
  const limit = typeof s.settings.limit === 'number' ? s.settings.limit : 4;
  const products = collectionId
    ? pickCollectionProducts(ctx.products, collection?.productIds ?? [], limit)
    : pickProducts(ctx.products, s.settings, categoryTree(ctx.tree));
  const categoryName = category ? ctx.tree.find((c) => c.id === category)?.name ?? ctx.categories.find((c) => c.id === category)?.name : null;
  const title = str(s.settings, 'title') ?? collection?.title ?? categoryName ?? ctx.t('featured');
  const viewAll = collection ? `${ctx.base}/collections/${collection.slug}` : category ? categoryPath(ctx.handle, ctx.tree.find((c) => c.id === category) ?? ctx.categories.find((c) => c.id === category) ?? { id: category }) : `${ctx.base}/all`;
  const id = `shop-${s.id}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <Title id={id} field="title">{title}</Title>
        <Link href={viewAll} className="text-sm font-medium underline">{ctx.t('viewAll')}</Link>
      </div>
      {products.length === 0 ? <p className="opacity-70">{ctx.t('noProducts')}</p> : <Cards s={s} ctx={ctx} products={products} label={title} />}
    </section>
  );
}

function ImageText({ s, ctx }: SectionProps) {
  const src = ctx.image(str(s.settings, 'image'));
  const title = textOr(str(s.settings, 'heading'), ctx, 'heading');
  const body = textOr(str(s.settings, 'text'), ctx, 'text');
  if (!src && !title && !body) return null;
  const right = s.settings.imageSide === 'right';
  return (
    <section className="grid items-center gap-6 @3xl:grid-cols-2">
      <Picture src={src} alt={str(s.settings, 'alt') ?? ''} preview={ctx.preview} className={`aspect-[4/3] w-full rounded-[var(--shop-radius)] ${right ? '@3xl:order-2' : ''}`} />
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
      <div className="grid gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3">
        {items.map(({ item, index }, i) => {
          const stars = num(item, 'stars', 0);
          const name = textOr(str(item, 'name'), ctx, 'name');
          return (
            <figure key={i} {...itemAttr(index)} className="flex flex-col gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 ring-1 ring-black/5">
              {stars > 0 && <p className="text-lg"><Stars value={stars} label={ctx.t('reviews.stars', { rating: stars })} /></p>}
              <blockquote className="whitespace-pre-line before:content-['“'] after:content-['”']">{textOr(str(item, 'quote'), ctx, 'quote')}</blockquote>
              {name && <figcaption className="text-sm font-semibold text-[var(--shop-primary)]">{name}</figcaption>}
            </figure>
          );
        })}
      </div>
    </section>
  );
}

export function FaqList({ items, base }: { items: Array<{ question: string; answer: string; index?: number | null }>; base: string }) {
  return (
    <div className="divide-y divide-black/10 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] ring-1 ring-black/5">
      {items.map((item, i) => (
        <details key={i} {...itemAttr(item.index ?? null)} className="group p-4">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 font-medium">
            <span>{item.question}</span><span aria-hidden className="transition group-open:rotate-45">+</span>
          </summary>
          <RichText text={item.answer} base={base} name="answer" className="mt-2 opacity-80" />
        </details>
      ))}
    </div>
  );
}

function Faq({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'question') && str(i, 'answer'), 3)
    .map(({ item, index }) => ({ index, question: textOr(str(item, 'question'), ctx, 'question')!, answer: textOr(str(item, 'answer'), ctx, 'answer')! }));
  if (!items.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <Title field="title">{str(s.settings, 'title') ?? ctx.t('faqTitle')}</Title>
      <FaqList items={items} base={ctx.base} />
    </section>
  );
}

function Video({ s, ctx }: SectionProps) {
  const url = str(s.settings, 'video');
  if (!url) return <Empty ctx={ctx} blocks={1} />;
  const yt = youtubeId(url);
  return (
    <section className="flex flex-col gap-3">
      {str(s.settings, 'title') && <div className={`${css.inset} ${css.above}`}><Title>{str(s.settings, 'title')}</Title></div>}
      {yt ? (
        // YouTube cannot be embedded (the app's CSP allows no outside frames): a poster that opens the video.
        <a href={`https://www.youtube.com/watch?v=${yt}`} target="_blank" rel="noopener noreferrer"
          className={`relative block aspect-video overflow-hidden rounded-[var(--shop-radius)] bg-black ${css.round}`} aria-label={ctx.t('playOnYouTube')}>
          <Img src={`https://i.ytimg.com/vi/${yt}/hqdefault.jpg`} className="size-full object-cover opacity-90" />
          <span className="absolute inset-0 grid place-items-center">
            <span className="flex h-14 items-center gap-2 rounded-full bg-black/75 px-5 text-sm font-semibold text-white">
              <Play className="size-5" aria-hidden />{ctx.t('playOnYouTube')}
            </span>
          </span>
        </a>
      ) : (
        <video src={url} controls preload="metadata" playsInline className={`aspect-video w-full rounded-[var(--shop-radius)] bg-black ${css.round}`} />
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
          const Icon = TRUST_ICON[item.icon as TrustIcon] ?? TRUST_ICON.truck;
          return (
            <li key={i} {...itemAttr(index)} className="flex items-center gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 ring-1 ring-black/5">
              <Icon className="size-6 shrink-0 text-[var(--shop-primary)]" aria-hidden />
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
      <ul className="flex flex-wrap items-center justify-center gap-x-8 gap-y-4">
        {logos.map(({ item, index }, i) => {
          const src = ctx.image(str(item, 'image'));
          return (
            <li key={i} {...itemAttr(index)}>
              {src ? <Img src={src} alt={str(item, 'name') ?? ''} className="h-10 w-auto max-w-[140px] object-contain opacity-80 @2xl:h-12" /> : <Picture src={null} preview={ctx.preview} className="h-12 w-28 rounded-[var(--shop-radius)]" />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Gallery({ s, ctx }: SectionProps) {
  const pictures = rows(s, ctx, (i) => ctx.image(str(i, 'image')), 4);
  if (!pictures.length) return null;
  const title = str(s.settings, 'title');
  return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-3 @5xl:grid-cols-4">
        {pictures.map(({ item, index }, i) => (
          <div key={i} {...itemAttr(index)}>
            <ShopLink link={str(item, 'link')} base={ctx.base} className="block">
              <Picture src={ctx.image(str(item, 'image'))} alt={str(item, 'alt') ?? ''} preview={ctx.preview} sizes="(min-width: 1024px) 25vw, 50vw" className="aspect-square w-full rounded-[var(--shop-radius)]" />
            </ShopLink>
          </div>
        ))}
      </div>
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
      labels={{ soldOut: labels.soldOut, from: labels.from, add: labels.add, added: labels.added, sale: ctx.t('card.sale', { percent: '{percent}' }) }} />
  );
}

const RENDERERS: Record<ShopSectionType, (props: SectionProps) => ReactNode> = {
  announcement: Announcement, banner: Banner, slideshow: Slideshow, categories: Categories, featured_collection: Products,
  product_grid: Products, image_text: ImageText, testimonials: Testimonials, faq: Faq, video: Video, text: Text, whatsapp: WhatsApp,
  offer: Offer, trust_badges: TrustBadges, logo_strip: LogoStrip, gallery: Gallery, signup: SignUp, best_sellers: BestSellers, recently_viewed: Recent,
  columns: Columns, collage: Collage, collection_list: CollectionList, featured_product: FeaturedProduct, stats: Stats, marquee: Marquee,
  before_after: BeforeAfterSection, lookbook: LookbookSection, steps: Steps, contact: Contact, quote: Quote, divider: Divider, blocks: Blocks,
};

/** Sections whose own picture or color runs to the screen's edges at full width; the others get a band behind content of page width. */
const EDGE_TO_EDGE: ReadonlySet<ShopSectionType> = new Set(['banner', 'slideshow', 'marquee', 'video', 'lookbook', 'announcement', 'offer', 'blocks']);
/** "Phone" and "desktop" split where the header folds its menu. The builder's preview dims a section that is hidden at its width, so it can still be picked. */
const SHOWN_ON = {
  all: { shop: '', preview: '' },
  phone: { shop: '@3xl:hidden', preview: '@3xl:opacity-35' },
  desktop: { shop: 'hidden @3xl:block', preview: 'opacity-35 @3xl:opacity-100' },
} as const;

/** One section with its own colors, space, width and screens. Its scheme only sets the shop's color variables again, so everything inside follows. */
function SectionBox({ s, ctx, first }: SectionProps) {
  const Render = RENDERERS[s.type];
  const scheme = s.style?.scheme && s.style.scheme !== 'page' ? s.style.scheme : null;
  const full = s.style?.width === 'full';
  // A blank section runs to the edges only with a picture behind it; without one it keeps page width on its colors.
  const bleed = full && EDGE_TO_EDGE.has(s.type) && (s.type !== 'blocks' || !!ctx.image(str(s.settings, 'image')));
  const shown = SHOWN_ON[s.style?.show ?? 'all'][ctx.preview ? 'preview' : 'shop'];
  return (
    <div data-section={s.id} data-space={s.style?.space} data-phone-space={s.style?.phoneSpace} data-motion={s.style?.motion} style={scheme ? colorCssVars(schemeColors(ctx.theme.colors, scheme)) as CSSProperties : undefined}
      className={[css.section, scheme && css.painted, full && css.full, bleed && css.bleed, full && (scheme || bleed) && css.flush, shown].filter(Boolean).join(' ')}>
      <Render s={s} ctx={ctx} first={first} />
    </div>
  );
}

/** Sections that can carry the page's main heading: those that are there at every width. */
const LEADS = (s: ShopSection) => (s.style?.show ?? 'all') === 'all' && (s.type === 'banner' || (s.type === 'blocks' && s.items.some(isMainHeading)));

/** `under`: below another page's main content, which already has its h1. `title`: the h1 for screen readers and search when no section has one. */
export function ShopSectionsView({ sections, ctx, under = false, title }: { sections: ShopSection[]; ctx: SectionContext; under?: boolean; title?: string }) {
  const visible = sections.filter((s) => !s.hidden);
  const lead = under ? undefined : visible.find(LEADS)?.id;
  const { spacing, motion } = ctx.theme.style;
  return (
    <>
      {!under && !lead && title && <h1 className="sr-only">{title}</h1>}
      <div data-spacing={spacing} data-preview={ctx.preview || undefined} className={`${css.sections} ${motion === 'fade' ? css.fade : ''}`}>
        {visible.map((s) => <SectionBox key={s.id} s={s} ctx={ctx} first={s.id === lead} />)}
      </div>
    </>
  );
}
