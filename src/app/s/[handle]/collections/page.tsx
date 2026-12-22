// Every published collection of the shop: its picture, name and how many products it holds.

import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { getTranslations } from 'next-intl/server';
import css from '@/components/shop-public/shop.module.css';
import { loadShopCollections } from '@/lib/commerce/catalogue/collection-directory';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { handle } = await params;
  const page = await loadShopCollections(handle);
  if (!page) return { robots: { index: false, follow: false } };
  const url = (await shopLinker(handle))(`/s/${handle}/collections`);
  const title = (await getTranslations('ShopPublic'))('collections');
  return { title, alternates: { canonical: url }, openGraph: { type: 'website', url, siteName: page.shop.name, title } };
}

export default async function ShopCollectionsPage({ params }: Props) {
  const { handle } = await params;
  const page = await loadShopCollections(handle);
  if (!page) return notFoundOrRedirect(handle, '/collections', {});
  const t = await getTranslations('ShopPublic');
  return (
    <div className="flex flex-col gap-5">
      <nav aria-label={t('breadcrumb')} className="text-sm opacity-70">
        <Link href={`/s/${handle}`} className="hover:underline">{t('home')}</Link>
      </nav>
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{t('collections')}</h1>
      {page.collections.length === 0 ? <p className="opacity-70">{t('noCollections')}</p> : (
        <ul className="grid grid-cols-2 gap-3 @2xl:grid-cols-3 @2xl:gap-4">
          {page.collections.map((c) => (
            <li key={c.slug} className="min-w-0">
              <Link href={`/s/${handle}/collections/${c.slug}`} className="flex flex-col gap-2">
                {c.image
                  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
                  ? <img src={c.image} srcSet={imageSrcSet(c.image)} sizes="(min-width: 768px) 33vw, 50vw" alt="" loading="lazy" className="aspect-square w-full rounded-[var(--shop-radius)] object-cover" />
                  : <span className="aspect-square w-full rounded-[var(--shop-radius)] bg-black/5" />}
                <span className="min-w-0">
                  <span className="block font-medium [overflow-wrap:anywhere]">{c.title}</span>
                  <span className="block text-sm opacity-70">{t('resultCount', { count: c.count })}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
