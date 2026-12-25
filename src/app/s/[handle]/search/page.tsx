import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { getShop } from '@/components/shop-public/load';
import { SEARCH_SORTS, searchShop } from '@/lib/commerce/shop-search';
import { allowedPicks, hasPicks, listHref, MAX_PAGES_SHOWN, readPagesShown, readPicks, type ListSearch } from '@/lib/commerce/shop-list-filter';
import { listOff, moduleOf } from '@/lib/commerce/shop-sections';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<ListSearch> };

// A results page is never indexed: its content is whatever was typed.
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('search.title'), robots: { index: false, follow: true } };
}

export default async function ShopSearchPage({ params, searchParams }: Props) {
  const { handle } = await params;
  const query = await searchParams;
  const { q, after } = query;
  const [shop, result] = await Promise.all([getShop(handle), searchShop(handle, typeof q === 'string' ? q : '', query)]);
  if (!shop || !result) notFound();
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const base = `/s/${handle}/search`;
  // Keyset paging (store Batch 6): the next page is ?after=<cursor> with the same words, sort and filters.
  const picks = allowedPicks(readPicks(query), listOff(result.list));
  const link = (more: Record<string, string | number | null>) =>
    listHref(base, { hidden: { q: result.query }, sort: result.sort === 'relevance' ? null : result.sort, picks, more });
  const later = typeof after === 'string' && after.length > 0;
  const shown = readPagesShown(query.more);
  const button = result.list?.listMore === 'button' && shown < MAX_PAGES_SHOWN;
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="search" above />
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>
        {result.query ? t('search.resultsFor', { query: result.query }) : t('search.title')}
      </h1>
      {result.similar && <p role="status" className="opacity-80">{t('search.similar')}</p>}
      {!result.query ? <p className="opacity-80">{t('search.prompt')}</p>
        // With filters in use the list stays, so they can be taken off again.
        : result.products.length === 0 && !hasPicks(picks) ? <p role="status" className="opacity-80">{t('search.noResults')}</p> : (
          <ProductList handle={handle} products={result.products} currency={shop.currency} layout={shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={result.list}
            circles={moduleOf(shop.modules, 'color_circles')}
            filters={{ action: base, hidden: { q: result.query }, sorts: SEARCH_SORTS, sort: result.sort, price: { min: picks.min === null ? '' : String(picks.min), max: picks.max === null ? '' : String(picks.max) },
              options: result.facets?.options, option: picks.options, facets: result.facets, picks }}
            total={result.total} empty={t(hasPicks(picks) ? 'noMatching' : 'search.noResults')}
            more={result.list?.listMore === 'button' ? { href: button && result.next ? link({ after: later ? after : null, more: shown + 1 }) : null } : undefined} />
        )}
      {result.query && (later || (result.next && !button)) && (
        <nav aria-label={t('pagination')} className="flex items-center justify-center gap-3 text-sm">
          {later && <Link href={link({})} className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('firstPage')}</Link>}
          {result.next && !button && <Link href={link({ after: result.next })} rel="next" className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('nextPage')}</Link>}
        </nav>
      )}
      <PageSections handle={handle} page="search" />
    </div>
  );
}
