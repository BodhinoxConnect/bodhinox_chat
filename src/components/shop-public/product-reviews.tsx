import type { ProductReviews } from '@/lib/commerce/review-data';
import type { DesignOf } from '@/lib/commerce/shop-design';
import css from './shop.module.css';

export type StarLook = DesignOf<'stars'>['look'];

/** Five stars filled to `value` (0 to 5); the text label is for screen readers. "outline" draws the edges of those that are not filled, "single" one star and the number. */
export function Stars({ value, label, look }: { value: number; label: string; look?: StarLook }) {
  if (look === 'single') return (
    <span role="img" aria-label={label} className="inline-flex items-baseline gap-1 whitespace-nowrap leading-none">
      <span aria-hidden className="text-[var(--shop-primary)]">★</span><span aria-hidden className="font-medium tabular-nums">{value}</span>
    </span>
  );
  return (
    <span role="img" aria-label={label} className="relative inline-block whitespace-nowrap leading-none">
      {look === 'outline' ? <span aria-hidden className="text-[var(--shop-primary)]">☆☆☆☆☆</span> : <span aria-hidden className="opacity-25">★★★★★</span>}
      <span aria-hidden className="absolute inset-y-0 left-0 overflow-hidden whitespace-nowrap text-[var(--shop-primary)]"
        style={{ width: `${Math.max(0, Math.min(5, value)) * 20}%` }}>★★★★★</span>
    </span>
  );
}

export interface ReviewLabels {
  title: string;
  /** "4.5 out of 5" */
  average: string;
  /** "12 reviews"; null leaves it out. */
  count: string | null;
  customer: string;
  /** Beside the name of a review the shop imported: it does not come from an order here. */
  imported?: string;
  /** Under the average, when it counts reviews the shop imported. */
  someImported?: string;
  /** Above the shop's answer. */
  reply?: string;
  /** (rating) => "4 out of 5 stars" */
  stars: (rating: number) => string;
}

/** The product page's reviews: average and count, then the latest published ones. Shows nothing when there are none. */
export function ProductReviewsSection({ reviews, locale, timeZone, labels, look }: { reviews: ProductReviews; locale: string; timeZone: string; labels: ReviewLabels; look?: StarLook }) {
  if (!reviews.summary) return null;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone });
  return (
    <section id="reviews" aria-labelledby="reviews-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="reviews-title" className={`text-xl font-semibold ${css.heading}`}>{labels.title}</h2>
        <p className="flex items-center gap-2 text-sm">
          {/* The rating in numbers stands beside them anyway. */}
          <Stars value={reviews.summary.average} label={labels.average} look={look === 'outline' ? look : undefined} />
          {labels.count === null ? <span>{labels.average}</span> : <span>{labels.average} · {labels.count}</span>}
        </p>
        {reviews.fromOrders !== undefined && labels.someImported && <p className="w-full text-xs opacity-70">{labels.someImported}</p>}
      </div>
      <ul className="grid gap-3 @3xl:grid-cols-2">
        {reviews.latest.map((r, i) => (
          <li key={i} className="flex flex-col gap-1 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 shadow-sm ring-1 ring-black/5">
            <div className="flex items-center justify-between gap-2 text-sm">
              <Stars value={r.rating} label={labels.stars(r.rating)} look={look} />
              <span className="text-xs opacity-60">{date.format(new Date(r.date))}</span>
            </div>
            {r.body && <p className="whitespace-pre-line break-words text-sm">{r.body}</p>}
            <p className="text-xs opacity-70">{r.reviewer ?? labels.customer}{r.imported && labels.imported && ` · ${labels.imported}`}</p>
            {r.reply && (
              <div className="mt-2 border-s-2 border-[var(--shop-primary)] ps-3 text-sm">
                {labels.reply && <p className="text-xs font-medium">{labels.reply}</p>}
                <p className="whitespace-pre-line break-words">{r.reply}</p>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
