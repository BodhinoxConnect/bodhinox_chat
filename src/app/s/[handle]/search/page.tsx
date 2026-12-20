import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { getShop } from '@/components/shop-public/load';
import { SEARCH_SORTS, searchShop } from '@/lib/commerce/shop-search';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<{ q?: string; sort?: string; after?: string }> };

// A results page is never indexed: its content is whatever was typed.
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('search.title'), robots: { index: false, follow: true } };
}

export default async function ShopSearchPage({ params, searchParams }: Props) {
  const { handle } = await params;
  const { q, sort, after } = await searchParams;
  const [shop, result] = await Promise.all([getShop(handle), searchShop(handle, typeof q === 'string' ? q : '', { sort, after })]);
  if (!shop || !result) notFound();
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const base = `/s/${handle}/search`;
  // Keyset paging (store Batch 6): the next page is ?after=<cursor> with the same words and sort.
  const link = (cursor: string | null) => {
    const qs = new URLSearchParams({ q: result.query });
    if (result.sort !== 'relevance') qs.set('sort', result.sort);
    if (cursor) qs.set('after', cursor);
    return `${base}?${qs.toString()}`;
  };
  const later = typeof after === 'string' && after.length > 0;
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="search" above />
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>
        {result.query ? t('search.resultsFor', { query: result.query }) : t('search.title')}
      </h1>
      {!result.query ? <p className="opacity-80">{t('search.prompt')}</p>
        : result.products.length === 0 ? <p role="status" className="opacity-80">{t('search.noResults')}</p> : (
          <ProductList handle={handle} products={result.products} currency={shop.currency} layout={shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={result.list}
            filters={{ action: base, hidden: { q: result.query }, sorts: SEARCH_SORTS, sort: result.sort }} total={result.total} empty={t('search.noResults')} />
        )}
      {result.query && (later || result.next) && (
        <nav aria-label={t('pagination')} className="flex items-center justify-center gap-3 text-sm">
          {later && <Link href={link(null)} className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('firstPage')}</Link>}
          {result.next && <Link href={link(result.next)} rel="next" className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('nextPage')}</Link>}
        </nav>
      )}
      <PageSections handle={handle} page="search" />
    </div>
  );
}
