// A collection page: the products an admin picked, or the products that match a smart collection's rules, in the
// shop's own style. Only published collections are shown, and only published products with a priced variant.
// Sort, filters and page are plain links and a GET form, so it works without JavaScript.

import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { getLocale, getTranslations } from 'next-intl/server';
import { PageSections } from '@/components/shop-public/page-sections';
import { ProductList } from '@/components/shop-public/product-list';
import type { ShopT } from '@/components/shop-public/shop-link';
import { listOff, moduleOf } from '@/lib/commerce/shop-sections';
import { COLLECTION_SORTS } from '@/lib/commerce/catalogue/collection-rules';
import { loadShopCollection } from '@/lib/commerce/public-shop';
import { allowedPicks, hasPicks, listHref, MAX_PAGES_SHOWN, readPagesShown, readPicks, type ListSearch } from '@/lib/commerce/shop-list-filter';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import css from '@/components/shop-public/shop.module.css';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { absoluteUrl, clip } from '@/lib/commerce/shop-seo';
import { hasSectionsAbove, ListPicture } from '@/components/shop-public/list-head';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string; slug: string }>; searchParams: Promise<ListSearch> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { handle, slug } = await params;
  const page = await loadShopCollection(handle, slug);
  if (!page) return { robots: { index: false, follow: false } };
  const url = (await shopLinker(handle))(`/s/${handle}/collections/${slug}`);
  const title = page.collection.seoTitle ?? page.collection.title;
  const description = page.collection.seoDescription ?? clip(page.collection.description, 160);
  const image = page.collection.image ? absoluteUrl(page.collection.image) : undefined;
  return {
    title, description,
    // Store Batch 6: absolute canonical and og:url.
    alternates: { canonical: url },
    openGraph: { type: 'website', url, siteName: page.shop.name, title, description, images: image },
    twitter: { card: image ? 'summary_large_image' : 'summary', title, description, images: image },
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
  const picks = allowedPicks(readPicks(query), listOff(page.list));
  const chosenSort = query.sort && !listOff(page.list).includes('sort') ? page.sort : null;
  const link = (n: number, more: number | null = null) => listHref(base, { sort: chosenSort, picks, more: { page: n > 1 ? n : null, more } });
  const shown = readPagesShown(query.more);
  const button = page.list?.listMore === 'button' && shown < MAX_PAGES_SHOWN;
  const left = page.page - 1 + shown < page.pages;
  const designed = await hasSectionsAbove(handle, page.design);
  return (
    <div className="flex flex-col gap-5">
      <PageSections handle={handle} page="catalogue" design={page.design} above />
      <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
        <Link href={`/s/${handle}`} className="hover:underline">{t('home')}</Link>
      </nav>
      {!designed && page.collection.image && <ListPicture src={page.collection.image} />}
      <div className="flex flex-col gap-2">
        <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{page.collection.title}</h1>
        {page.collection.description && <p className="max-w-2xl whitespace-pre-line opacity-80">{page.collection.description}</p>}
      </div>

      <ProductList handle={handle} products={page.products} currency={page.shop.currency} layout={page.shop.theme.layout} locale={locale} t={t as unknown as ShopT} list={page.list}
        circles={moduleOf(page.shop.modules, 'color_circles')}
        filters={{ action: base, sorts: COLLECTION_SORTS, sort: page.sort, price: { min: picks.min === null ? '' : String(picks.min), max: picks.max === null ? '' : String(picks.max) },
          options: page.facets.options, option: picks.options, facets: page.facets, picks }}
        total={page.total} empty={t(hasPicks(picks) ? 'noMatching' : 'noProducts')}
        more={page.list?.listMore === 'button' ? { href: button && left ? link(page.page, shown + 1) : null } : undefined} />
      {page.pages > 1 && !button && (
        <nav aria-label={t('pagination')} className="flex items-center justify-center gap-3 text-sm">
          {page.page > 1 && <Link href={link(page.page - 1)} rel="prev" className="rounded-[var(--shop-button-radius)] border border-black/15 px-4 py-2">{t('prevPage')}</Link>}
          <span>{t('pageOf', { page: page.page, pages: page.pages })}</span>
          {left && <Link href={link(page.page + shown)} rel="next" className="rounded-[var(--shop-button-radius)] border border-black/15 px-4 py-2">{t('nextPage')}</Link>}
        </nav>
      )}
      <PageSections handle={handle} page="catalogue" design={page.design} />
    </div>
  );
}
