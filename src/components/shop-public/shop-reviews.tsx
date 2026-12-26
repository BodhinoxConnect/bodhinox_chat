/**
 * The reviews buyers wrote, as a section and as a block: stars, words, the first letter of a name, the day and the product. They come from the
 * shop's published reviews alone. The shop draws nothing without one; only the builder shows examples, which say that they are examples.
 */
import type { PublicReview, ShopReview, ShopReviews } from '@/lib/commerce/review-data';
import { productPath } from '@/lib/commerce/shop-paths';
import { reviewsKey, type FieldValues } from '@/lib/commerce/shop-sections';
import Link from './shop-nav';
import { boxOf, join } from './design';
import { Stars } from './product-reviews';
import { behind, num, str, Title, type SectionContext, type SectionProps } from './section-kit';
import { CardRows } from './section-options';
import css from './shop.module.css';

/** The reviews for these values; undefined when they were not read (in the builder, until the draft is saved). */
export const reviewsOf = (values: FieldValues, ctx: SectionContext): ShopReviews | undefined => ctx.reviews?.[reviewsKey(values)];

/** A review on its card, or alone and large. */
function Review({ review, values, ctx, large = false }: { review: PublicReview & { product?: ShopReview['product'] }; values: FieldValues; ctx: SectionContext; large?: boolean }) {
  const { t } = ctx, { rating, body, reviewer, date, product, reply, imported } = review;
  return (
    <figure className={large ? 'mx-auto flex max-w-3xl flex-col items-center gap-3 text-center'
      : 'flex flex-col gap-2 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-5 text-[var(--shop-text)] ring-1 ring-black/5'}>
      <p className={large ? 'text-2xl' : 'text-lg'}><Stars value={rating} label={t('reviews.stars', { rating })} look={ctx.theme.layout.look?.stars} /></p>
      {body && <blockquote className={`whitespace-pre-line [overflow-wrap:anywhere] before:content-['“'] after:content-['”'] ${large ? 'text-xl leading-snug @3xl:text-3xl' : ''}`}>{body}</blockquote>}
      {reply && (
        <div className={large ? 'text-sm' : 'border-s-2 border-[var(--shop-primary)] ps-3 text-sm'}>
          <p className="text-xs font-medium">{t('reviews.reply')}</p>
          <p className="whitespace-pre-line [overflow-wrap:anywhere]">{reply}</p>
        </div>
      )}
      <figcaption className="mt-auto flex max-w-full flex-col text-sm">
        <span>{reviewer ?? t('reviews.customer')}{imported && <span className="opacity-70"> · {t('reviews.imported')}</span>}{date && <span className="opacity-70"> · {new Intl.DateTimeFormat(ctx.locale, { dateStyle: 'medium', timeZone: ctx.timeZone ?? 'UTC' }).format(new Date(date))}</span>}</span>
        {product && str(values, 'reviewProduct') !== 'no' && (
          <Link href={productPath(ctx.handle, { id: product.address, slug: product.address })} className="inline-flex min-h-11 items-center font-medium underline underline-offset-4 [overflow-wrap:anywhere]">{product.name}</Link>
        )}
      </figcaption>
    </figure>
  );
}

function ReviewList({ values, ctx, label }: { values: FieldValues; ctx: SectionContext; label: string }) {
  const latest: PublicReview[] = reviewsOf(values, ctx)?.latest ?? [], look = str(values, 'reviewLook');
  const shown = latest.length ? latest : [5, 5, 4].map((rating) => ({ rating, body: ctx.t('sample.review'), reviewer: null, date: '' }));
  // Without words there is little to draw large.
  if (look === 'large') return <Review review={shown.find((r) => r.body) ?? shown[0]} values={values} ctx={ctx} large />;
  return (
    <CardRows values={{ view: look === 'slider' ? look : null }} ctx={ctx} label={label} words gap="gap-3" usual="grid gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3" usualColumns={3}>
      {shown.slice(0, num(values, 'reviewCount', 6)).map((review, i) => <Review key={i} review={review} values={values} ctx={ctx} />)}
    </CardRows>
  );
}

/** "4.6 out of 5 · 128 reviews", of every review in the scope and not only those that are shown. */
function Average({ values, ctx }: { values: FieldValues; ctx: SectionContext }) {
  const reviews = reviewsOf(values, ctx), summary = reviews?.summary;
  if (!summary || str(values, 'reviewAverage') === 'no') return null;
  const average = ctx.t('reviews.average', { average: summary.average });
  const line = <p className="flex flex-wrap items-center gap-x-2 text-sm"><Stars value={summary.average} label={average} look={ctx.theme.layout.look?.stars === 'outline' ? 'outline' : undefined} /><span>{average} · {ctx.t('reviews.count', { count: summary.count })}</span></p>;
  return reviews?.someImported ? <div>{line}<p className="text-xs opacity-70">{ctx.t('reviews.someImported')}</p></div> : line;
}

export function ShopReviewsSection({ s, ctx }: SectionProps) {
  if (!ctx.preview && !reviewsOf(s.settings, ctx)?.latest.length) return null;
  const id = `shop-${s.id}`, title = str(s.settings, 'title') ?? ctx.t('reviews.title');
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <Title id={id} field="title">{title}</Title>
        <Average values={s.settings} ctx={ctx} />
      </div>
      <ReviewList values={s.settings} ctx={ctx} label={title} />
    </section>
  );
}

export function ReviewsBlock({ item, ctx }: { item: FieldValues; ctx: SectionContext }) {
  const look = boxOf(item, ctx.theme.colors, behind(ctx));
  return (
    <div style={look?.style} className={join('flex w-full flex-col gap-3 text-left', look?.className)}>
      <Average values={item} ctx={ctx} />
      {/* A container of its own: the cards count with the width of their column, not of the page. */}
      <div className={`@container w-full ${css.goods}`}><ReviewList values={item} ctx={ctx} label={ctx.t('reviews.title')} /></div>
    </div>
  );
}
