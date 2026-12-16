/**
 * The pieces of a blank section that came later: a list, a question that opens, a quote, a label, a countdown, product cards and the
 * shop's social profiles. Same rules as shop-section-blocks.tsx: each is asked first whether it has anything to show on the shop, and
 * the preview draws a sample where it has not.
 */
import { Fragment, type ReactNode } from 'react';
import { ArrowRight, Check, Star, type LucideIcon } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { categoryTree, pickCollectionProducts, pickProducts, TAB_COUNT, type FieldValues } from '@/lib/commerce/shop-sections';
import { SOCIAL_KEYS, socialName, type ShopSocial } from '@/lib/commerce/shop-templates';
import { both, boxOf, join, lettersOf, pick, widthOf } from './design';
import { OfferCountdown } from './offer-countdown';
import { ProductCards } from './product-cards';
import { Stars } from './product-reviews';
import { RichText } from './rich-text';
import { behind, buttonTone, Empty, FoldIcon, FoldSign, num, str, textOr, type SectionContext } from './section-kit';
import { ShopTabs, type ShopTab } from './shop-tabs';
import css from './shop.module.css';

type BlockProps = { item: FieldValues; ctx: SectionContext };

const MARKS: Record<string, LucideIcon | undefined> = { check: Check, arrow: ArrowRight, star: Star };
const LIST_SIZE: Record<string, string> = { normal: '', small: 'text-sm', large: 'text-lg @3xl:text-xl' };
/** Lines of text as points. The builder types in the whole list at once, so the lines keep their line breaks between the points. */
export function ListBlock({ item, ctx }: BlockProps) {
  const points = textOr(str(item, 'points'), ctx, 'points')!.split('\n').filter((line) => line.trim());
  const mark = pick(item, 'mark', 'check');
  const Mark = MARKS[mark];
  const Tag = mark === 'number' ? 'ol' : 'ul';
  const look = both(boxOf(item, ctx.theme.colors, behind(ctx)), lettersOf(item), widthOf(item));
  return (
    <Tag data-field="points" style={look?.style}
      className={join('flex max-w-full flex-col gap-2 whitespace-pre-line text-left', LIST_SIZE[pick(item, 'textSize', 'normal')], mark === 'number' && css.numbers, look?.className)}>
      {points.map((point, i) => (
        <Fragment key={i}>
          {i > 0 && '\n'}
          <li className="flex items-start gap-2.5">
            {Mark ? <Mark className={`mt-[0.2em] size-[1.1em] shrink-0 text-[var(--mark,var(--shop-primary))] ${mark === 'star' ? 'fill-current' : ''}`} aria-hidden />
              : mark === 'dot' && <span aria-hidden className="mt-[0.55em] size-[0.4em] shrink-0 rounded-full bg-[var(--mark,var(--shop-primary))]" />}
            <span className="min-w-0 [overflow-wrap:anywhere]">{point}</span>
          </li>
        </Fragment>
      ))}
    </Tag>
  );
}

export function FoldBlock({ item, ctx }: BlockProps) {
  const look = boxOf(item, ctx.theme.colors, behind(ctx)), icon = str(item, 'foldIcon');
  const question = <span data-field="question" className="min-w-0 [overflow-wrap:anywhere]">{textOr(str(item, 'question'), ctx, 'question')}</span>;
  return (
    <details open={pick(item, 'folded', 'closed') === 'open'} style={look?.style}
      className={join('group w-full rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 text-left text-[var(--shop-text)] ring-1 ring-black/5 [--pad-x:1rem] [--pad-y:1rem]', look?.className)}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 font-medium">
        {icon ? <span className="flex min-w-0 items-center gap-3"><FoldIcon name={icon} />{question}</span> : question}<FoldSign arrow={str(item, 'foldSign') === 'arrow'} />
      </summary>
      <RichText text={textOr(str(item, 'answer'), ctx, 'answer')!} base={ctx.base} name="answer" className="mt-2 opacity-80" />
    </details>
  );
}

/** The tabs with a title and words, in their order; the preview also draws the ones that are begun, and two to begin with. */
export function tabsIn(item: FieldValues, ctx: SectionContext): ShopTab[] {
  return Array.from({ length: TAB_COUNT }, (_, i) => i + 1).flatMap((n) => {
    const title = str(item, `tab${n}`), words = str(item, `tabText${n}`);
    if (ctx.preview ? !title && !words && n > 2 : !title || !words) return [];
    return { field: `tab${n}`, title: textOr(title, ctx, 'tab')!, words: <RichText text={textOr(words, ctx, 'tabText')!} base={ctx.base} name={`tabText${n}`} className="opacity-80" /> };
  });
}
export function TabsBlock({ item, ctx }: BlockProps) {
  const look = both(boxOf(item, ctx.theme.colors, behind(ctx)), widthOf(item));
  return <div style={look?.style} className={join('w-full min-w-0 text-left', look?.className)}><ShopTabs tabs={tabsIn(item, ctx)} preview={ctx.preview} /></div>;
}

export function QuoteBlock({ item, ctx }: BlockProps) {
  const look = both(boxOf(item, ctx.theme.colors, behind(ctx)), widthOf(item)), words = lettersOf(item);
  const stars = num(item, 'stars', 0);
  const name = textOr(str(item, 'name'), ctx, 'name');
  return (
    <figure style={look?.style} className={join('flex flex-col gap-3 [overflow-wrap:anywhere]', num(item, 'width', 100) < 100 ? '' : 'max-w-[min(100%,65ch)]', look?.className)}>
      {stars > 0 && <p className="text-lg"><Stars value={stars} label={ctx.t('reviews.stars', { rating: stars })} look={ctx.theme.layout.look?.stars} /></p>}
      <blockquote data-field="quote" style={words?.style} className={join("whitespace-pre-line text-lg leading-snug before:content-['“'] after:content-['”'] @3xl:text-xl", words?.className)}>{textOr(str(item, 'quote'), ctx, 'quote')}</blockquote>
      {name && <figcaption data-field="name" className="text-sm font-semibold">{name}</figcaption>}
    </figure>
  );
}

export const TONE = { filled: 'primary', accent: 'accent', outline: 'outline' } as const;

export function LabelBlock({ item, ctx }: BlockProps) {
  const look = boxOf(item, undefined, behind(ctx));
  const tone = pick(item, 'tone', 'filled');
  return (
    <span data-field="text" style={look?.style}
      className={join('inline-block max-w-full text-sm font-semibold [overflow-wrap:anywhere] [--grow:1.05]', tone === 'plain' ? '' : `rounded-[var(--shop-button-radius)] px-3 py-1 [--pad-x:0.75rem] [--pad-y:0.25rem] ${buttonTone(TONE[tone as keyof typeof TONE])}`, look?.className)}>
      {textOr(str(item, 'text'), ctx, 'label')}
    </span>
  );
}

/** Whether a moment has passed, and one that has not for the preview's sample (kept out of render bodies). */
export const isOver = (iso: string) => Date.parse(iso) <= Date.now();
const inThreeDays = () => new Date(Date.now() + 3 * 86_400_000).toISOString();

export function CountdownBlock({ item, ctx }: BlockProps) {
  const { t } = ctx;
  const endsAt = str(item, 'endsAt');
  const over = !!endsAt && isOver(endsAt);
  const look = boxOf(item, ctx.theme.colors, behind(ctx));
  return (
    <div style={look?.style} className={join('max-w-full', look?.className)}>
      <OfferCountdown endsAt={!endsAt || over ? inThreeDays() : endsAt} className={css.clock}
        labels={{ endsIn: t('offer.endsIn'), days: t('offer.days'), hours: t('offer.hours'), minutes: t('offer.minutes'), seconds: t('offer.seconds') }}>{null}</OfferCountdown>
      {over && <p className="mt-2 text-sm opacity-80">{t('offer.ended')}</p>}
    </div>
  );
}

/** The products of a products block: its collection's, its category's, or the shop's first ones. A collection that is gone or not published has none. */
export function productsOf(item: FieldValues, ctx: SectionContext): PublicProduct[] {
  const collection = str(item, 'collection'), limit = num(item, 'limit', 4);
  return collection ? pickCollectionProducts(ctx.products, ctx.collections?.[collection]?.productIds ?? [], limit) : pickProducts(ctx.products, { ...item, limit }, categoryTree(ctx.tree), ctx.newest);
}

export function ProductsBlock({ item, ctx, textClass }: BlockProps & { textClass: string }) {
  const products = productsOf(item, ctx);
  const look = boxOf(item, ctx.theme.colors, behind(ctx));
  if (!products.length) return <div className="w-full"><Empty ctx={ctx} blocks={2} /></div>;
  const label = ctx.collections?.[str(item, 'collection') ?? '']?.title ?? ctx.t('featured');
  return (
    <div style={look?.style} className={join('w-full text-left', textClass, look?.className)}>
      {/* A container of its own: the cards count with the width of their column, not of the page. */}
      <div className={`@container w-full ${css.goods}`}><ProductCards values={item} ctx={ctx} products={products} label={label} /></div>
    </div>
  );
}

/** The icon set has no marks of other companies, so these are drawn here. */
const GLYPHS: Record<keyof ShopSocial, ReactNode> = {
  instagram: <g fill="none" stroke="currentColor" strokeWidth={2}><rect x="3.5" y="3.5" width="17" height="17" rx="5" /><circle cx="12" cy="12" r="4" /><circle cx="17.2" cy="6.8" r="1.1" fill="currentColor" stroke="none" /></g>,
  facebook: <path fill="currentColor" d="M13.6 21v-8h2.7l.5-3.2h-3.2V7.9c0-1 .4-1.7 1.8-1.7H17V3.4c-.4-.1-1.2-.2-2.1-.2-2.6 0-4.3 1.6-4.3 4.3v2.3H7.7V13h2.9v8z" />,
  youtube: <path fill="currentColor" fillRule="evenodd" d="M5.5 5h13A3.5 3.5 0 0 1 22 8.5v7a3.5 3.5 0 0 1-3.5 3.5h-13A3.5 3.5 0 0 1 2 15.5v-7A3.5 3.5 0 0 1 5.5 5zM10 8.7v6.6l5.6-3.3z" />,
  x: <g fill="none" stroke="currentColor" strokeLinejoin="round"><path strokeWidth={1.7} d="M4 4h4.3L20 20h-4.3z" /><path strokeWidth={2} strokeLinecap="round" d="M19 4.2l-5.6 6.2M10.4 13.8 4.8 20" /></g>,
  pinterest: <g fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M10 17.2V7.6h2.8a3 3 0 0 1 0 6H10" /></g>,
  linkedin: <g fill="currentColor"><circle cx="5.5" cy="5.4" r="2" /><path d="M3.8 9.4h3.4v11.1H3.8zM10 9.4h3.4v1.5c.7-1.1 1.8-1.8 3.4-1.8 2.9 0 4.2 1.8 4.2 5v6.4h-3.4v-5.9c0-1.6-.6-2.5-1.9-2.5s-2.3.9-2.3 2.6v5.8H10z" /></g>,
  telegram: <path fill="currentColor" d="M21.5 3.5 2.5 11l5.3 1.9L18 6.4 10.6 14l7.2 5.8zM8.9 14.4l.7 5.2 2.6-2.7z" />,
  tiktok: <g fill="none" stroke="currentColor" strokeWidth={2.6}><circle cx="9.5" cy="15.7" r="4" /><path d="M13.5 15.7V3.2c.3 3 2.6 5.2 5.8 5.4" /></g>,
  threads: <g fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"><circle cx="11.5" cy="12.5" r="3.6" /><path d="M15.1 8.9v4.6c0 3.4 5.4 3.2 5.4-1.5a8.5 8.5 0 1 0-3.6 6.9" /></g>,
  whatsapp: <g fill="none" stroke="currentColor" strokeLinejoin="round" strokeLinecap="round"><path strokeWidth={1.9} d="M4 20l1.2-4.1a8.3 8.3 0 1 1 3 2.9z" /><path strokeWidth={2} d="M9.2 8.8c.2 3.2 2.6 5.6 5.8 6l1-1.6-2-1-1 .9c-.9-.5-1.5-1.1-2-2l.9-1-1-2z" /></g>,
  link: <g fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3A4.5 4.5 0 0 0 13 4.6l-1.3 1.3" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3A4.5 4.5 0 0 0 11 19.4l1.3-1.3" /></g>,
};

/** Whether the shop has a social profile to show. */
export const hasSocial = (ctx: SectionContext) => SOCIAL_KEYS.some((key) => ctx.theme.social[key]);

export function SocialBlock({ item, ctx }: BlockProps) {
  const own = SOCIAL_KEYS.filter((key) => ctx.theme.social[key]);
  const names = pick(item, 'socialLook', 'icons') === 'names';
  // Each profile is a button of its own and has the colors and the edge; the room inside is around all of them.
  const look = boxOf({ ...item, pad: null, phonePad: null }, undefined, behind(ctx)), room = boxOf({ pad: num(item, 'pad', 0), phonePad: item.phonePad });
  const className = join(`border border-current/20 hover:bg-black/5 rounded-full [--grow:1.05] ${names ? 'inline-flex min-h-11 items-center px-4 text-sm font-medium' : 'grid size-11 place-items-center'}`, look?.className);
  return (
    <div style={room?.style} className={join('flex max-w-full flex-wrap gap-2', room?.className)}>
      {(own.length ? own : SOCIAL_KEYS.slice(0, 3)).map((key) => {
        const href = ctx.theme.social[key], name = socialName(key, href);
        // The free link is called by its host, which may be longer than the line.
        const words = names && key === 'link' ? `${className} max-w-full py-1 [overflow-wrap:anywhere]` : className;
        const inside = names ? name : <svg viewBox="0 0 24 24" className="size-5" aria-hidden>{GLYPHS[key]}</svg>;
        return href
          ? <a key={key} href={href} target="_blank" rel="noopener noreferrer nofollow" aria-label={names ? undefined : name} style={look?.style} className={words}>{inside}</a>
          : <span key={key} style={look?.style} className={className}>{inside}</span>;
      })}
    </div>
  );
}
