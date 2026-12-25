/**
 * What every home page section shares: the context it is drawn from, its
 * title, buttons and pictures, and the neutral stand-ins the editor's preview
 * shows where nothing was written yet. Pure, for the server and the browser.
 */
import type { CSSProperties, ReactNode } from 'react';
import { ArrowRight, ChevronDown, ImageIcon } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ShopReviews } from '@/lib/commerce/review-data';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { isHidden, type FieldValues, type ShopFooter, type ShopSection, type TrustIcon } from '@/lib/commerce/shop-sections';
import { themeOn, type ResolvedShopTheme, type ShopColors } from '@/lib/commerce/shop-templates';
import { BackVideo } from './back-video';
import { priceText } from './price-text';
import { ShopLink, type ShopT } from './shop-link';
import { TRUST_ICON } from './trust-icons';
import css from './shop.module.css';

export interface SectionContext {
  base: string;
  handle: string;
  /** The shop's name, and the time zone its year starts in, for the copyright line. */
  shopName?: string;
  timeZone?: string;
  theme: ResolvedShopTheme;
  currency: string | null;
  locale: string;
  products: PublicProduct[];
  /** Their ids, the latest added first, for the sections that ask for that order. */
  newest?: string[];
  categories: Array<{ id: string; slug?: string | null; name: string }>;
  tree: Array<{ id: string; slug?: string | null; parentId: string | null; name?: string }>;
  /** Collections that sections name (published ones on the shop; every one in the editor's preview). */
  collections?: Record<string, { slug: string; title: string; productIds: string[] }>;
  /** The shop's reviews for the sections that show them, by reviewsKey(). In the builder those that were not read yet are missing. */
  reviews?: Record<string, ShopReviews>;
  /** The campaign words of the shop's sections for some visitors (PublicShop). */
  visitorWords?: string[];
  whatsappPhone: string | null;
  /** The footer's contact details, for the contact section. */
  contact?: ShopFooter['contact'];
  /** An image ref (https URL or media:<id>) to a URL the page can load. */
  image: (ref: string | null) => string | null;
  t: ShopT;
  /** "Best sellers" products in sales rank order (the home loader); the editor's preview uses its first products instead. */
  bestSellers?: PublicProduct[];
  /** The editor's preview: empty sections show neutral stand-ins instead of nothing. */
  preview?: boolean;
  /** The time the page is drawn at: sections outside their dates are left out. Not given in the builder, which shows every one. */
  now?: number;
  /** The shop's chat button is at the left: the button of a video behind a section goes to the right. */
  chatLeft?: boolean;
  /** The page the sections are on, where their own CSS is drawn (takesOwnCss). Not given: none is. */
  ownCss?: string;
  /** The colors of the section, when it has its own: see-through colors are drawn on them. Not given: the page's. */
  on?: Pick<ShopColors, 'background' | 'surface'>;
}

/** The context for what is drawn on other colors. */
export const standingOn = (ctx: SectionContext, on: NonNullable<SectionContext['on']>): SectionContext => ({ ...ctx, on, theme: themeOn(ctx.theme, on.background) });
/** The color that a block lies on. */
export const behind = (ctx: SectionContext): string => (ctx.on ?? ctx.theme.colors).background;

/**
 * The builder lets the owner type on the page itself. It finds a field by `data-field` (or `data-rich`, for marked text) on the element that
 * holds its words, else by the element whose only text is the field's value (or `sample.<field key>`). So every written text stands alone in
 * its own element, with its line breaks kept by whitespace-pre-line; words that are the shop's own default carry `data-field`.
 */
export interface SectionProps { s: ShopSection; ctx: SectionContext; /** The page's first banner carries its h1. */ first?: boolean }

export const str = (values: FieldValues, key: string): string | null => (typeof values[key] === 'string' ? values[key] as string : null);
export const num = (values: FieldValues, key: string, fallback: number): number => (typeof values[key] === 'number' ? values[key] as number : fallback);

/** A written text, or in the preview the neutral stand-in `sample.<key>`. */
export const textOr = (value: string | null, ctx: SectionContext, key: string): string | null => value ?? (ctx.preview ? ctx.t(`sample.${key}`) : null);

/** One repeated block and its place in the section (null for the preview's padding, which is not a real block). */
export interface Row { item: FieldValues; index: number | null }

/**
 * The blocks to draw: on the shop only those with content. The preview draws every block so each can be picked, and fills a section
 * nobody has written in yet up to `sample` blocks, so it already looks like something. A hidden block is in neither, like a hidden section.
 */
export function rows(s: ShopSection, ctx: SectionContext, has: (item: FieldValues, index: number) => unknown, sample: number): Row[] {
  const all: Row[] = s.items.map((item, index) => ({ item, index })).filter(({ index }) => !isHidden(s.items, index));
  const written = all.filter((r) => has(r.item, r.index!));
  if (!ctx.preview) return written;
  const padding = written.length ? 0 : Math.max(0, sample - all.length);
  return [...all, ...Array.from({ length: padding }, (): Row => ({ item: {}, index: null }))];
}
/** The attribute the builder finds a block by. */
export const itemAttr = (index: number | null) => ({ 'data-item': index ?? undefined });

export function Title({ children, id, field, className = '' }: { children: ReactNode; id?: string; field?: string; className?: string }) {
  return <h2 id={id} data-field={field} className={`text-xl font-semibold @2xl:text-2xl ${css.heading} ${className}`}>{children}</h2>;
}

/** The heading of a block: one level below the section's title, or the section's own level when it has none. */
export function BlockHeading({ under, children, className = 'text-lg font-semibold' }: { under: unknown; children: ReactNode; className?: string }) {
  const Tag = under ? 'h3' : 'h2';
  return <Tag className={`${className} ${css.heading}`}>{children}</Tag>;
}

export type ButtonTone = 'primary' | 'accent' | 'outline';
export const buttonTone = (tone: ButtonTone): string => (tone === 'accent' ? 'bg-[var(--shop-accent)] text-[var(--shop-on-accent)]'
  : tone === 'outline' ? 'border border-current'
    : 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)]');

export function Button({ link, base, label, field, tone = 'primary' }: { link: string | null; base: string; label: string; field?: string; tone?: ButtonTone }) {
  return (
    <ShopLink link={link} base={base} className={`inline-flex h-12 items-center rounded-[var(--shop-button-radius)] px-6 font-semibold ${buttonTone(tone)}`}>
      <span data-field={field}>{label}</span>
    </ShopLink>
  );
}

/** A quieter link with an arrow, for blocks that sit side by side. */
export function MoreLink({ link, base, label, field }: { link: string | null; base: string; label: string; field?: string }) {
  return (
    <ShopLink link={link} base={base} className="inline-flex min-h-11 items-center gap-1.5 font-semibold underline decoration-1 underline-offset-4">
      <span data-field={field}>{label}</span><ArrowRight className="size-4 shrink-0" aria-hidden />
    </ShopLink>
  );
}

export function Img({ src, className, style, alt = '', sizes = '100vw', eager = false }: { src: string; className: string; style?: CSSProperties; alt?: string; sizes?: string; /** The picture the page opens with. */ eager?: boolean }) {
  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
  return <img src={src} srcSet={imageSrcSet(src)} sizes={sizes} alt={alt} loading={eager ? 'eager' : 'lazy'} className={className} style={style} />;
}

/** A picture, or in the preview a neutral block of the same shape (the shop itself shows nothing). */
export function Picture({ src, preview, className, style, alt, sizes }: { src: string | null; preview?: boolean; className: string; style?: CSSProperties; alt?: string; sizes?: string }) {
  if (src) return <Img src={src} alt={alt} sizes={sizes} className={`${className} object-cover`} style={style} />;
  if (!preview) return null;
  return (
    <span aria-hidden className={`${className} grid place-items-center bg-[color-mix(in_srgb,var(--shop-text)_10%,var(--shop-bg))] text-[var(--shop-text)]`} style={style}>
      <ImageIcon className="size-8 opacity-35" strokeWidth={1.5} />
    </span>
  );
}

/** The sign at the end of a question (in a `<details className="group">`), and the icon the owner put before it. */
export const FoldSign = ({ arrow }: { arrow: boolean }) => (arrow ? <ChevronDown className="size-5 shrink-0 transition group-open:rotate-180" aria-hidden /> : <span aria-hidden className="transition group-open:rotate-45">+</span>);
export function FoldIcon({ name }: { name: string | null | undefined }) {
  const Icon = TRUST_ICON[name as TrustIcon];
  return Icon ? <Icon className="size-5 shrink-0 text-[var(--mark,var(--shop-primary))]" aria-hidden /> : null;
}

/** How a picture behind words lies there (the field `fit`). */
export const fitClass = (values: FieldValues): string => (str(values, 'fit') === 'whole' ? 'object-contain' : 'object-cover');

/** What the owner chose for a video file that buyers start themselves: its picture before, what it shows in words, and whether it starts again. */
export const playerOf = (values: FieldValues, ctx: SectionContext) => {
  const cover = ctx.image(str(values, 'cover'));
  return {
    poster: cover ? (imageSrcSet(cover) ? `${cover}?w=1080` : cover) : undefined, 'aria-label': str(values, 'videoWords') ?? undefined, loop: str(values, 'loops') === 'yes' || undefined,
  };
};
/** A video file that fills its place instead of standing whole in it. */
export const videoFit = (values: FieldValues): string => (str(values, 'videoFit') === 'cover' ? ' object-cover' : '');

/** The owner's video behind a section (the fields `backVideo` and `videoPhone`), over its picture and under its words; `shade` is the section's own dark layer. */
export function Film({ values, ctx, shade }: { values: FieldValues; ctx: SectionContext; shade: CSSProperties }) {
  const src = str(values, 'backVideo');
  return src && <BackVideo src={src} shade={shade} phones={str(values, 'videoPhone') === 'yes'} side={ctx.chatLeft ? 'right' : 'left'} labels={{ pause: ctx.t('backVideo.pause'), play: ctx.t('backVideo.play') }} />;
}
/** What lies behind a video without a picture: white words can be read on it until it plays, and where it does not. */
export const NoCover = () => <div aria-hidden className="absolute inset-0 -z-10 bg-neutral-800" />;
/** Room for the video's button under the words, where it can play. */
export const filmRoom = (values: FieldValues): string => (!str(values, 'backVideo') ? '' : str(values, 'videoPhone') === 'yes' ? ' pb-[4.25rem]!' : ' @3xl:pb-[4.25rem]!');

/** The preview's stand-in for a section that has nothing to draw yet: its shape in grey, and what to do. */
export function Empty({ ctx, blocks = 3 }: { ctx: SectionContext; blocks?: number }) {
  if (!ctx.preview) return null;
  return (
    <div className="flex flex-col gap-3">
      <div aria-hidden className="grid gap-3" style={{ gridTemplateColumns: `repeat(${blocks}, minmax(0, 1fr))` }}>
        {Array.from({ length: blocks }, (_, i) => <Picture key={i} src={null} preview className={`w-full rounded-[var(--shop-radius)] ${blocks === 1 ? 'aspect-[21/9]' : 'aspect-[4/3]'}`} />)}
      </div>
      <p className="text-center text-sm opacity-70">{ctx.t('emptySection')}</p>
    </div>
  );
}

/** A product's lowest price as text, its struck-through price, and whether anything is left. */
export function priceOf(product: PublicProduct, ctx: Pick<SectionContext, 'currency' | 'locale' | 't' | 'theme'>) {
  const cheapest = [...product.variants].sort((a, b) => a.priceMinor - b.priceMinor)[0];
  const varied = new Set(product.variants.map((v) => v.priceMinor)).size > 1;
  const money = (minor: number) => priceText(minor, ctx.currency, ctx.locale, ctx.theme.layout.look?.code);
  const before = cheapest && cheapest.compareAtMinor !== null && cheapest.compareAtMinor > cheapest.priceMinor ? money(cheapest.compareAtMinor) : null;
  return {
    now: cheapest ? `${varied ? `${ctx.t('from')} ` : ''}${money(cheapest.priceMinor)}` : '',
    before,
    soldOut: product.variants.every((v) => !v.inStock),
  };
}
