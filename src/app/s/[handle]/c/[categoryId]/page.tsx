// A category page: the category's products (and its sub-categories'), with
// sort, a price range and one option filter as a plain GET form, so it works
// without JavaScript and every filtered view has its own link.

import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { permanentRedirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { moduleOf } from '@/lib/commerce/shop-sections';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { CATEGORY_SORTS, loadShopCategory } from '@/lib/commerce/public-shop';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import { categoryPath, isUuidShaped } from '@/lib/commerce/shop-paths';
import css from '@/components/shop-public/shop.module.css';
import { shopLinker } from '@/lib/commerce/shop-base-url';

export const dynamic = 'force-dynamic';

type Search = { sort?: string; min?: string; max?: string; option?: string; after?: string };
// `categoryId` is the address segment: the category's slug, or its id from an old link (answered with a 308 to the slug address).
type Props = { params: Promise<{ handle: string; categoryId: string }>; searchParams: Promise<Search> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { handle, categoryId } = await params;
  const page = await loadShopCategory(handle, categoryId);
  if (!page) return { robots: { index: false, follow: false } };
  const url = (await shopLinker(handle))(categoryPath(handle, page.category));
  return {
    title: page.category.name, alternates: { canonical: url },
    openGraph: { type: 'website', url, siteName: page.shop.name, title: page.category.name },
    twitter: { card: 'summary', title: page.category.name },
  };
}

export default async function ShopCategoryPage({ params, searchParams }: Props) {
  const { handle, categoryId } = await params;
  const query = await searchParams;
  const page = await loadShopCategory(handle, categoryId, query);
  if (!page) return notFoundOrRedirect(handle, `/c/${categoryId}`, query);
  const base = categoryPath(handle, page.category);
  // An old id link moves for good to the readable address (308), keeping its filters.
  if (isUuidShaped(categoryId) && page.category.slug) {
    const qs = new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => typeof e[1] === 'string')).toString();
    permanentRedirect(qs ? `${base}?${qs}` : base);
  }
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  // Keyset paging (store Batch 6): the next page is ?after=<cursor> with the same filters; "first page" drops the cursor.
  const off = page.list?.off ?? [];
  const pageLink = (after: string | null) => {
    const qs = new URLSearchParams();
    for (const key of ['sort', 'min', 'max', 'option'] as const) if (!off.includes(key === 'min' || key === 'max' ? 'price' : key) && typeof query[key] === 'string' && query[key]) qs.set(key, query[key]!);
    if (after) qs.set('after', after);
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  };
  const later = typeof query.after === 'string' && query.after.length > 0;
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="catalogue" design={page.design} above />
      <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
        <Link href={`/s/${handle}`} className="hover:underline">{t('home')}</Link>
        {page.category.parentId && <> {' / '}<Link href={categoryPath(handle, { id: page.category.parentId, slug: page.category.parentSlug })} className="hover:underline">{t('up')}</Link></>}
      </nav>
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{page.category.name}</h1>
      {page.children.length > 0 && (
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4">
          {page.children.map((c) => (
            <Link key={c.id} href={categoryPath(handle, c)}
              className="inline-flex h-11 shrink-0 items-center rounded-full border border-black/15 bg-[var(--shop-surface)] px-4 text-sm">{c.name}</Link>
          ))}
        </div>
      )}

      <ProductList handle={handle} products={page.products} currency={page.shop.currency} layout={page.shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={page.list} circles={moduleOf(page.shop.modules, 'color_circles')}
        filters={{ action: base, sorts: CATEGORY_SORTS, sort: page.sort, price: { min: query.min ?? '', max: query.max ?? '' }, options: page.options, option: query.option ?? '' }}
        total={page.total} empty={t('noMatching')} />
      {(later || page.next) && (
        <nav aria-label={t('pagination')} className="flex items-center justify-center gap-3 text-sm">
          {later && <Link href={pageLink(null)} className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('firstPage')}</Link>}
          {page.next && <Link href={pageLink(page.next)} rel="next" className="inline-flex h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-4">{t('nextPage')}</Link>}
        </nav>
      )}
      <PageSections handle={handle} page="catalogue" design={page.design} />
    </div>
  );
}
