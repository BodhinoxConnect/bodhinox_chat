import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from '@/components/shop-public/shop-nav';
import { permanentRedirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { BrowseBeacon } from '@/components/shop-public/browse-beacon';
import { ProductBuy } from '@/components/shop-public/product-buy';
import { ProductMedia } from '@/components/shop-public/product-gallery';
import { ReviewsBlock, TogetherBlock } from '@/components/shop-public/product-extras';
import { PageSections } from '@/components/shop-public/page-sections';
import { RecordRecentlyViewed } from '@/components/shop-public/recently-viewed';
import type { ShopT } from '@/components/shop-public/shop-link';
import { shouldReportBrowse } from '@/lib/commerce/browse-reminder-config';
import { loadShopProduct } from '@/lib/commerce/public-shop';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import { runningOffers } from '@/lib/commerce/shop-offers';
import { moduleOf, type ShopModuleId } from '@/lib/commerce/shop-sections';
import { categoryPath, isUuidShaped, jsonLdScript, productPath, withCampaign, type AddressQuery } from '@/lib/commerce/shop-paths';
import { absoluteUrl, productJsonLd, productListing, shopOrigin } from '@/lib/commerce/shop-seo';

export const dynamic = 'force-dynamic';

// `productId` is the address segment: the product's slug, or its id from an old link (answered with a 308 to the slug address).
type Props = { params: Promise<{ handle: string; productId: string }>; searchParams: Promise<AddressQuery> };

export async function generateMetadata({ params }: Pick<Props, 'params'>): Promise<Metadata> {
  const { handle, productId } = await params;
  const page = await loadShopProduct(handle, productId);
  if (!page) return { robots: { index: false, follow: false } };
  // Store Batch 6: the seller's search listing (else name, description, first image); canonical and og:url are the slug address.
  const listing = productListing({ handle, shopName: page.shop.name, currency: page.shop.currency, product: page.product, seo: page.seo });
  const url = (await shopLinker(handle))(productPath(handle, page.product));
  const image = listing.image ? absoluteUrl(listing.image) : undefined;
  return {
    title: listing.title, description: listing.description,
    alternates: { canonical: url },
    openGraph: { type: 'website', url, siteName: page.shop.name, title: listing.title, description: listing.description, images: image },
    twitter: { card: image ? 'summary_large_image' : 'summary', title: listing.title, description: listing.description, images: image },
  };
}

export default async function ShopProductPage({ params, searchParams }: Props) {
  const { handle, productId } = await params;
  const page = await loadShopProduct(handle, productId);
  if (!page) return notFoundOrRedirect(handle, `/p/${productId}`, await searchParams);
  // An old id link moves for good to the readable address (308), keeping its campaign words.
  if (isUuidShaped(productId) && page.product.slug) permanentRedirect(withCampaign(productPath(handle, page.product), await searchParams));
  const t = await getTranslations('ShopPublic') as unknown as ShopT;
  const link = await shopLinker(handle);
  const locale = await getLocale();
  const { product, reviews } = page;
  const on = (id: ShopModuleId) => moduleOf(page.shop.modules, id).on;
  // v1.4-b: only a buyer with an account cookie reports the view (the server checks the session).
  const remind = !page.shop.preview && shouldReportBrowse((await headers()).get('cookie'));
  // What the search engines are told: the product (with its brand, barcode and latest reviews; the shop's answers and imported reviews stay out)
  // and the trail to it.
  const ordered = reviews.latest.filter((r) => !r.imported);
  const [productLd, ...otherLd] = productJsonLd({ handle, shopName: page.shop.name, currency: page.shop.currency, seo: page.seo,
    product: reviews.fromOrders === undefined ? product : { ...product, rating: reviews.fromOrders } }, shopOrigin(), link);
  const ld = [{
    ...productLd,
    ...(page.seo.brand && { brand: { '@type': 'Brand', name: page.seo.brand } }),
    ...(page.seo.gtin && { gtin: page.seo.gtin }),
    ...(on('reviews') && ordered.length && { review: ordered.slice(0, 5).map((r) => ({
      '@type': 'Review', reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5, worstRating: 1 },
      author: { '@type': 'Person', name: r.reviewer ?? t('reviews.customer') }, datePublished: r.date, ...(r.body && { reviewBody: r.body }),
    })) }),
  }, ...otherLd];
  const alts = Object.fromEntries(product.images.flatMap((url, i) => (product.imageAlts?.[i] ? [[url, product.imageAlts[i]]] : [])));
  return (
    <div className="flex flex-col gap-10">
      {/* JSON is escaped for a script body (no "</script>" break-out): jsonLdScript. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(ld) }} />
      <PageSections handle={handle} page="product" design={page.design} above />
      <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
        <Link href={`/s/${handle}`} className="hover:underline">{t('home')}</Link>
        {product.categoryId && product.categoryName && (
          <>
            {' / '}
            <Link href={categoryPath(handle, { id: product.categoryId, slug: product.categorySlug })} className="hover:underline">{product.categoryName}</Link>
          </>
        )}
      </nav>
      <ProductMedia alts={alts} video={page.video}>
      <ProductBuy handle={handle} product={product} currency={page.shop.currency} canNotify={page.shop.ordering.whatsapp}
        layout={page.shop.theme.layout} whatsappPhone={page.shop.whatsappPhone} modules={page.shop.modules} main={page.main} texts={page.texts} offers={page.offers && runningOffers(page.offers)} cod={page.cod} taxIncluded={page.shop.pricesIncludeTax} />
      </ProductMedia>
      <RecordRecentlyViewed handle={handle} productId={product.id} />
      {remind && <BrowseBeacon handle={handle} productId={product.id} />}
      {on('reviews') && <ReviewsBlock reviews={reviews} locale={locale} timeZone={page.shop.timeZone} t={t} linked={page.shop.theme.design?.prices?.stars} noCount={!!page.shop.theme.design?.stars?.count} look={page.shop.theme.layout.look?.stars} />}
      {on('bought_together') && <TogetherBlock products={page.boughtTogether} related={page.togetherIsRelated} handle={handle} currency={page.shop.currency}
        layout={page.shop.theme.layout} locale={locale} t={t} picked={page.picked} />}
      <PageSections handle={handle} page="product" design={page.design} />
    </div>
  );
}
