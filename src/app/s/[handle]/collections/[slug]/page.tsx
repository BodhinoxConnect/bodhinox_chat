// A collection page: the products an admin picked, or the products that match a smart collection's rules, in the
// shop's own style. Only published collections are shown, and only published products with a priced variant.
// Sort and page are plain links, so it works without JavaScript.

import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { getLocale, getTranslations } from 'next-intl/server';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { COLLECTION_SORTS } from '@/lib/commerce/catalogue/collection-rules';
import { loadShopCollection } from '@/lib/commerce/public-shop';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import css from '@/components/shop-public/shop.module.css';
import { shopLinker } from '@/lib/commerce/shop-base-url';

export const dynamic = 'force-dynamic';

type Search = { sort?: string; page?: string };
type Props = { params: Promise<{ handle: string; slug: string }>; searchParams: Promise<Search> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { handle, slug } = await params;
  const page = await loadShopCollection(handle, slug);
  if (!page) return { robots: { index: false, follow: false } };
  const url = (await shopLinker(handle))(`/s/${handle}/collections/${slug}`);
  return {
    title: page.collection.title, description: page.collection.description?.slice(0, 160) ?? undefined,
    // Store Batch 6: absolute canonical and og:url.
    alternates: { canonical: url },
    openGraph: { type: 'website', url, siteName: page.shop.name, title: page.collection.title },
  };
}

export default async function ShopCollectionPage({ params, searchParams }: Props) {
  const { handle, slug } = await params;
  const query = await searchParams;
  const page = await loadShopCollection(handle, slug, query);
  if (!page) return notFoundOrRedirect(handle, `/collections/${slug}`, query);
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const base = `/s/${handle}/collections/${slug}`;
  const link = (n: number, sort: string) => {
    const qs = new URLSearchParams();
    if (query.sort && sort && !page.list?.off?.includes('sort')) qs.set('sort', sort);
    if (n > 1) qs.set('page', String(n));
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  };
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="catalogue" design={page.design} above />
      <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
        <Link href={`/s/${handle}`} className="hover:underline">{t('home')}</Link>
      </nav>
      <div className="flex flex-col gap-2">
        <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{page.collection.title}</h1>
        {page.collection.description && <p className="max-w-2xl whitespace-pre-line opacity-80">{page.collection.description}</p>}
      </div>

      <ProductList handle={handle} products={page.products} currency={page.shop.currency} layout={page.shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={page.list}
        filters={{ action: base, sorts: COLLECTION_SORTS, sort: page.sort }} total={page.total} empty={t('noMatching')} />
      {page.pages > 1 && (
        <nav aria-label={t('pagination')} className="flex items-center justify-center gap-3 text-sm">
          {page.page > 1 && <Link href={link(page.page - 1, page.sort)} rel="prev" className="rounded-[var(--shop-button-radius)] border border-black/15 px-4 py-2">{t('prevPage')}</Link>}
          <span>{t('pageOf', { page: page.page, pages: page.pages })}</span>
          {page.page < page.pages && <Link href={link(page.page + 1, page.sort)} rel="next" className="rounded-[var(--shop-button-radius)] border border-black/15 px-4 py-2">{t('nextPage')}</Link>}
        </nav>
      )}
      <PageSections handle={handle} page="catalogue" design={page.design} />
    </div>
  );
}
