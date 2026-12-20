import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { moduleOf } from '@/lib/commerce/shop-sections';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { CATEGORY_SORTS, loadShopAll } from '@/lib/commerce/public-shop';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<{ sort?: string; min?: string; max?: string; option?: string; after?: string }> };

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
  const { list } = data, off = list?.off ?? [];
  const asked = (key: 'min' | 'max' | 'option') => (list?.all && !off.includes(key === 'option' ? key : 'price') && typeof query[key] === 'string' ? query[key] : '');
  const min = asked('min'), max = asked('max'), option = asked('option');
  const next = new URLSearchParams();
  if (data.sort && data.sort !== 'featured') next.set('sort', data.sort);
  for (const [key, value] of Object.entries({ min, max, option })) if (value) next.set(key, value);
  if (data.next) next.set('after', data.next);
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="catalogue" above />
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{t('allProducts')}</h1>
      <ProductList handle={handle} products={data.products} currency={data.shop.currency} layout={data.shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={list} circles={moduleOf(data.shop.modules, 'color_circles')}
        filters={data.sort && { action: base, sorts: CATEGORY_SORTS, sort: data.sort, price: { min, max }, options: data.options, option }}
        total={data.total} empty={t(min || max || option ? 'noMatching' : 'noProducts')} />
      {data.next && (
        <Link href={`${base}?${next.toString()}`} rel="next"
          className="mx-auto rounded-[var(--shop-button-radius)] border border-black/15 px-5 py-3 text-sm font-medium">{t('nextPage')}</Link>
      )}
      <PageSections handle={handle} page="catalogue" />
    </div>
  );
}
