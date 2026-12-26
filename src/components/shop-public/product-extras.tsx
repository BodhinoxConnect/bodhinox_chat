/**
 * The blocks under the product itself: its reviews and the products bought
 * with it. Pure, so the builder's product preview draws the same ones.
 */
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ProductReviews } from '@/lib/commerce/review-data';
import type { DrawnLayout } from '@/lib/commerce/shop-templates';
import { buttonLabels, inSlider, ProductCard, ProductGrid } from './product-card';
import { ProductReviewsSection, Stars, type StarLook } from './product-reviews';
import type { ShopT } from './shop-link';
import { ShopSlider } from './shop-slider';
import css from './shop.module.css';

/** Nothing without reviews; `preview` shows where they will be, without making any up. */
export function ReviewsBlock({ reviews, locale, timeZone, t, preview = false, linked = false, noCount = false, look }: { look?: StarLook; reviews: ProductReviews | null; locale: string; timeZone: string; t: ShopT; preview?: boolean; /** The stars at the price lead here: it then stops below the header. */ linked?: boolean; /** The number of reviews is left out. */ noCount?: boolean }) {
  const summary = reviews?.summary;
  if (!reviews || !summary) return preview ? (
    <section data-module="reviews" className="flex flex-col gap-4">
      <h2 className={`text-xl font-semibold ${css.heading}`}>{t('reviews.title')}</h2>
      <p className="flex flex-col gap-1 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 text-sm ring-1 ring-black/5"><Stars value={0} label="" /><span className="opacity-70">{t('sample.reviews')}</span></p>
    </section>
  ) : null;
  return (
    <div data-module="reviews" className={linked ? '[&>section]:scroll-mt-36' : undefined}>
      <ProductReviewsSection reviews={reviews} look={look} locale={locale} timeZone={timeZone} labels={{
        title: t('reviews.title'), customer: t('reviews.customer'), stars: (rating) => t('reviews.stars', { rating }),
        average: t('reviews.average', { average: summary.average }), count: noCount ? null : t('reviews.count', { count: summary.count }), reply: t('reviews.reply'), imported: t('reviews.imported'), someImported: t('reviews.someImported'),
      }} />
    </div>
  );
}

/** Products bought together with this one, or from the same shelf when nobody has yet (`related`). */
export function TogetherBlock({ products, related, handle, currency, layout, locale, t, picked = 0 }: {
  products: PublicProduct[]; related: boolean; handle: string; currency: string | null; layout: DrawnLayout; locale: string; t: ShopT; /** Chosen by hand: all of them are shown. */ picked?: number;
}) {
  if (!products.length) return null;
  const own = layout.look?.together;
  const title = own?.title && own.title !== 'like' ? `together.${own.title}` : own?.title || related ? 'related' : 'boughtTogether';
  const slides = own?.view === 'slider', columns = own?.columns ? Number(own.columns) as 2 | 3 | 4 : layout.columns;
  const cards = products.slice(0, Math.max(Number(own?.count ?? 4), picked)).map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={currency} layout={slides ? inSlider(layout) : layout} locale={locale} labels={{ soldOut: t('soldOut'), from: t('from'), ...buttonLabels(t, layout) }} />);
  return (
    <section data-module="bought_together" className="flex flex-col gap-4">
      <h2 className={`text-xl font-semibold ${css.heading}`}>{t(title)}</h2>
      {slides
        ? <ShopSlider columns={columns} label={t(title)} labels={{ previous: t('slider.previous'), next: t('slider.next') }} gap={layout.look?.card?.across}>{cards}</ShopSlider>
        : <ProductGrid columns={columns} look={layout.look}>{cards}</ProductGrid>}
    </section>
  );
}
