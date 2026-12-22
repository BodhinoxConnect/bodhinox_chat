/**
 * Sections for a web form, the shop's articles, a quick order, content tabs and branches, and two ways other sections lay their things out:
 * a picture card among products, and uneven ("bento") tiles. Same rules as shop-sections.tsx.
 */
import type { ReactNode } from 'react';
import { Clock, MapPin, Phone } from 'lucide-react';
import Link from '@/components/shop-public/shop-nav';
import { PublicWebForm } from '@/components/web-forms/public-web-form';
import { postsKey, type SectionForm, type SectionPost } from '@/lib/commerce/shop-section-data';
import { bentoSpan } from '@/lib/commerce/shop-section-edges';
import { categoryTree, pickCollectionProducts, pickProducts } from '@/lib/commerce/shop-sections';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { join } from './design';
import { FinerRows } from './finer-rows';
import { priceText } from './price-text';
import { cardLabels, ProductCard, ProductGrid, inSlider } from './product-card';
import { RichText } from './rich-text';
import { BlockHeading, Button, Empty, itemAttr, num, Picture, rows, str, textOr, Title, type SectionContext, type SectionProps } from './section-kit';
import { ShopLink } from './shop-link';
import { ShopSlider } from './shop-slider';
import { QuickOrder, type OrderRow } from './shop-sections-buy';
import { ContentTabs } from './shop-sections-tabs';
import css from './shop.module.css';

/** What these sections are drawn from besides the usual; without it they show nothing on the shop, and a stand-in in the builder. */
export type ExtraContext = SectionContext & {
  /** The live web forms, by id. `url`: seen on the shop's own address, where a form is opened on the app's instead. */
  forms?: Record<string, SectionForm & { url?: string }>;
  /** The shop's articles, by postsKey(). */
  posts?: Record<string, SectionPost[]>;
  /** A visit through a preview link: the draft is looked at, nothing is sent. */
  previewVisit?: boolean;
};

// ---------------------------------------------------------------------------
// Web form

/** A web form in the shop's colors. The builder and a preview visit show its shape and never send anything. */
export function FormCard({ id, ctx }: { id: string | null; ctx: ExtraContext }) {
  const form = id ? ctx.forms?.[id] : undefined;
  if (ctx.preview || (ctx.previewVisit && form)) {
    return (
      <div aria-hidden className="flex w-full max-w-lg flex-col gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-6 text-[var(--shop-text)] ring-1 ring-black/5">
        <p className="font-semibold">{form?.name ?? ctx.t('sectionForm.preview')}</p>
        {[0, 1].map((i) => <span key={i} className="h-11 rounded-[var(--shop-radius)] border border-current/20" />)}
        <span className="h-11 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] opacity-60" />
      </div>
    );
  }
  if (!form) return null;
  // Its API answers on the app's address only.
  if (form.url) return <a href={form.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-12 items-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 font-semibold text-[var(--shop-on-primary)]">{ctx.t('linkPage.formOpen')}</a>;
  return <div className={`flex w-full justify-center text-start ${css.form}`}><PublicWebForm formKey={form.key} /></div>;
}

export function FormSection({ s, ctx }: SectionProps & { ctx: ExtraContext }) {
  const id = str(s.settings, 'form');
  if (!ctx.preview && !(id && ctx.forms?.[id])) return null;
  const title = str(s.settings, 'title');
  return (
    <section className="flex flex-col items-center gap-3 text-center">
      {title && <Title field="title">{title}</Title>}
      {str(s.settings, 'text') && <p data-field="text" className="max-w-xl opacity-80">{str(s.settings, 'text')}</p>}
      <FormCard id={id} ctx={ctx} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Articles

export function BlogPosts({ s, ctx }: SectionProps & { ctx: ExtraContext }) {
  const posts = ctx.posts?.[postsKey(s.settings)] ?? [];
  if (!posts.length) return <Empty ctx={ctx} />;
  const id = `shop-${s.id}`;
  const day = new Intl.DateTimeFormat(ctx.locale, { dateStyle: 'medium', timeZone: ctx.timeZone ?? 'UTC' });
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <Title id={id} field="title">{str(s.settings, 'title') ?? ctx.t('sectionPosts.title')}</Title>
      <ul className="grid gap-x-4 gap-y-6 @2xl:grid-cols-2 @3xl:grid-cols-3">
        {posts.map((post) => (
          <li key={post.slug} className="min-w-0">
            <Link href={`${ctx.base}/blog/${post.slug}`} className="group flex flex-col gap-2">
              {post.image && <Picture src={ctx.image(post.image)} alt={post.imageAlt ?? ''} preview={ctx.preview} sizes="(min-width: 768px) 33vw, 100vw" className={`aspect-[4/3] w-full rounded-[var(--shop-radius)] ${css.round}`} />}
              <h3 className={`text-lg font-semibold [overflow-wrap:anywhere] group-hover:underline ${css.heading}`}>{post.title}</h3>
              <time dateTime={post.publishedAt} className="text-sm opacity-70">{day.format(new Date(post.publishedAt))}</time>
              {post.excerpt && <p className="line-clamp-3 opacity-80">{post.excerpt}</p>}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Quick order

/** The products of a collection or a category, as a featured collection picks them. */
function orderProducts({ s, ctx }: SectionProps): PublicProduct[] {
  const collectionId = str(s.settings, 'collection'), limit = num(s.settings, 'limit', 6);
  return collectionId
    ? pickCollectionProducts(ctx.products, ctx.collections?.[collectionId]?.productIds ?? [], limit)
    : pickProducts(ctx.products, s.settings, categoryTree(ctx.tree), ctx.newest);
}

export function QuickOrderSection({ s, ctx }: SectionProps) {
  const products = orderProducts({ s, ctx });
  if (!products.length) return <Empty ctx={ctx} />;
  const money = (minor: number) => priceText(minor, ctx.currency, ctx.locale, ctx.theme.layout.look?.code);
  // Only what a row shows goes to the browser.
  const list: OrderRow[] = products.map((p) => ({
    id: p.id, name: p.name, image: p.images[0] ?? null,
    variants: p.variants.map((v) => ({ id: v.id, label: Object.values(v.options).join(' / ') || p.name, price: money(v.priceMinor), inStock: v.inStock, available: v.available })),
  }));
  return (
    <section className="flex flex-col gap-3">
      <Title field="title">{str(s.settings, 'title') ?? ctx.t('quickOrder.title')}</Title>
      <QuickOrder handle={ctx.handle} rows={list} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Content tabs

export function ContentTabsSection({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'label'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  const tabs = items.map(({ item, index }, i) => {
    const src = ctx.image(str(item, 'image'));
    const head = textOr(str(item, 'heading'), ctx, 'heading'), body = textOr(str(item, 'text'), ctx, 'text');
    return {
      index,
      label: str(item, 'label') ?? ctx.t('sectionTabs.tab', { n: i + 1 }),
      panel: (
        <div className={src ? 'grid items-center gap-6 @3xl:grid-cols-2' : 'max-w-3xl'}>
          {src && <Picture src={src} alt={str(item, 'alt') ?? ''} className={`aspect-[4/3] w-full rounded-[var(--shop-radius)] ${css.round}`} />}
          <div className="flex min-w-0 flex-col items-start gap-3">
            {head && <BlockHeading under={title}>{head}</BlockHeading>}
            {body && <RichText text={body} base={ctx.base} className="opacity-80" />}
            {str(item, 'buttonLabel') && <Button link={str(item, 'buttonLink') ?? '/all'} base={ctx.base} label={str(item, 'buttonLabel')!} />}
          </div>
        </div>
      ),
    };
  });
  return (
    <section className="flex flex-col gap-3">
      {title && <Title>{title}</Title>}
      <ContentTabs tabs={tabs} label={title ?? ctx.t('sectionTabs.label')} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Branches

export function Branches({ s, ctx }: SectionProps) {
  const items = rows(s, ctx, (i) => str(i, 'name'), 3);
  if (!items.length) return null;
  const title = str(s.settings, 'title');
  const icon = 'mt-0.5 size-5 shrink-0 text-[var(--shop-primary)]';
  return (
    <section className="flex flex-col gap-4">
      {title && <Title>{title}</Title>}
      <ul className="grid gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3">
        {items.map(({ item, index }, i) => {
          const name = textOr(str(item, 'name'), ctx, 'name');
          const address = str(item, 'branchAddress'), phone = str(item, 'branchPhone'), hours = str(item, 'branchHours');
          return (
            <li key={i} {...itemAttr(index)} className="flex min-w-0 flex-col gap-2 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 text-[var(--shop-text)] ring-1 ring-black/5">
              {name && <BlockHeading under={title}>{name}</BlockHeading>}
              {address && <p className="flex gap-3"><MapPin className={icon} role="img" aria-label={ctx.t('contactAddress')} /><span className="whitespace-pre-line [overflow-wrap:anywhere]">{address}</span></p>}
              {phone && <p className="flex gap-3"><Phone className={icon} role="img" aria-label={ctx.t('contactPhone')} /><a href={`tel:${phone.replace(/[^+0-9]/g, '')}`} dir="ltr" className="inline-flex min-h-11 items-center hover:underline">{phone}</a></p>}
              {hours && <p className="flex gap-3"><Clock className={icon} role="img" aria-label={ctx.t('contactHours')} /><span>{hours}</span></p>}
              {/* A link, not a map: the shop loads nothing from other sites. */}
              {address && <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.replace(/\s+/g, ' '))}`} target="_blank" rel="noopener noreferrer"
                className="mt-auto inline-flex min-h-11 items-center self-start font-semibold underline underline-offset-4">{ctx.t('openInMaps')}</a>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Uneven tiles

const SPAN = { big: 'col-span-2 row-span-2', wide: 'col-span-2', full: 'col-span-2 @3xl:col-span-4', one: '' } as const;

/** Tiles of different sizes; each child fills its tile. */
export function Bento({ gap = 'gap-2', children }: { gap?: string; children: { key: number; index: number | null; node: ReactNode }[] }) {
  return (
    <div className={`grid grid-flow-dense auto-rows-[10rem] grid-cols-2 @3xl:auto-rows-[13rem] @3xl:grid-cols-4 ${gap}`}>
      {children.map(({ key, index, node }, i) => <div key={key} {...itemAttr(index)} className={join('min-h-0 min-w-0', SPAN[bentoSpan(i, children.length)])}>{node}</div>)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// A card among the products

const PHONE_USUAL: Record<number, string> = { 2: '', 3: '@3xl:grid-cols-3', 4: '@3xl:grid-cols-3 @5xl:grid-cols-4', 5: '@3xl:grid-cols-4 @5xl:grid-cols-5' };

/** A product grid with the owner's own picture card at its place. */
export function PromoProducts({ s, ctx, products, label, image }: SectionProps & { products: PublicProduct[]; label: string; image: string }) {
  const { settings } = s;
  const own = Number(str(settings, 'columns'));
  const columns = own >= 2 && own <= 5 ? own as 2 | 3 | 4 | 5 : ctx.theme.layout.columns;
  const usual = ctx.theme.layout, layout = settings.view === 'slider' ? inSlider(usual) : usual;
  const phone = settings.onPhones === 'one' && settings.view !== 'slider' && settings.view !== 'phoneSlider' ? 1 : undefined;
  const cards = products.map((p) => <ProductCard key={p.id} handle={ctx.handle} product={p} currency={ctx.currency} layout={layout} locale={ctx.locale} labels={cardLabels(ctx.t)} phone={phone} />);
  const heading = str(settings, 'promoHeading'), words = str(settings, 'promoText');
  cards.splice(Math.min(num(settings, 'promoAt', 3) - 1, cards.length), 0, (
    <div key="promo" className="flex min-w-0 flex-col">
      <ShopLink link={str(settings, 'promoLink')} base={ctx.base} className="group flex h-full flex-col gap-2">
        <span className={`relative block min-h-40 grow overflow-hidden rounded-[var(--shop-radius)] ${usual.image === 'portrait' ? 'aspect-[4/5]' : 'aspect-square'} ${css.round}`}>
          <Picture src={image} alt={heading ?? words ?? ''} preview={ctx.preview} sizes="(min-width: 768px) 25vw, 50vw" className="absolute inset-0 size-full" />
        </span>
        {heading && <span data-field="promoHeading" className="font-semibold [overflow-wrap:anywhere] group-hover:underline">{heading}</span>}
        {words && <span data-field="promoText" className="text-sm opacity-80 [overflow-wrap:anywhere]">{words}</span>}
      </ShopLink>
    </div>
  ));
  if (settings.view === 'slider') return <ShopSlider columns={columns} label={label} labels={{ previous: ctx.t('slider.previous'), next: ctx.t('slider.next') }} gap={usual.look?.card?.across}>{cards}</ShopSlider>;
  if (settings.view === 'phoneSlider') return <FinerRows values={settings} ctx={ctx} label={label} gap="gap-3 @2xl:gap-4" usual={`grid grid-cols-2 gap-3 @2xl:gap-4 ${PHONE_USUAL[columns]}`} usualColumns={columns}>{cards}</FinerRows>;
  return <ProductGrid columns={columns} look={usual.look} phone={phone}>{cards}</ProductGrid>;
}
