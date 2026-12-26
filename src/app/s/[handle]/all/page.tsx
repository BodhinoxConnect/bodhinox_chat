import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { listOff, moduleOf } from '@/lib/commerce/shop-sections';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { CATEGORY_SORTS, loadShopAll } from '@/lib/commerce/public-shop';
import { allowedPicks, hasPicks, listHref, MAX_PAGES_SHOWN, readPagesShown, readPicks, type ListSearch } from '@/lib/commerce/shop-list-filter';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

// A filter chosen more than once is in the address more than once.
type Props = { params: Promise<{ handle: string }>; searchParams: Promise<ListSearch> };

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('allProducts') };
}

export default async function ShopAllPage({ params, searchParams }: Props) {
  const { handle } = await params;
  const query = await searchParams;
  const data = await loadShopAll(handle, query);
  if (!data) notFound();
  const t = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const base = `/s/${handle}/all`;
  // What the shop does not offer here is not in the form, nor in the links. Without sorting and filters nothing is.
  const { list } = data;
  const picks = allowedPicks(readPicks(list?.all ? query : {}), listOff(list));
  const min = picks.min === null ? '' : String(picks.min), max = picks.max === null ? '' : String(picks.max);
  const sort = data.sort && data.sort !== 'featured' ? data.sort : null;
  const after = typeof query.after === 'string' && query.after ? query.after : null;
  const shown = readPagesShown(query.more);
  const button = list?.listMore === 'button' && shown < MAX_PAGES_SHOWN;
  const link = (more: Record<string, string | number | null>) => listHref(base, { sort, picks, more });
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="catalogue" above />
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{t('allProducts')}</h1>
      <ProductList handle={handle} products={data.products} currency={data.shop.currency} layout={data.shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={list} circles={moduleOf(data.shop.modules, 'color_circles')}
        filters={data.sort && { action: base, sorts: CATEGORY_SORTS, sort: data.sort, price: { min, max }, options: data.options, option: picks.options, facets: data.facets, picks }}
        total={data.total} empty={t(hasPicks(picks) ? 'noMatching' : 'noProducts')}
        more={list?.listMore === 'button' ? { href: button && data.next ? link({ after, more: shown + 1 }) : null } : undefined} />
      {data.next && !button && (
        <Link href={link({ after: data.next })} rel="next"
          className="mx-auto rounded-[var(--shop-button-radius)] border border-black/15 px-5 py-3 text-sm font-medium">{t('nextPage')}</Link>
      )}
      <PageSections handle={handle} page="catalogue" />
    </div>
  );
}
