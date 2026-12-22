// /s/<handle>/wishlist: what this visitor saved for later. The list lives in their browser (wishlist-store.ts), so the page
// itself holds nothing personal; it is still never indexed.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getShop } from '@/components/shop-public/load';
import { WishlistView } from '@/components/shop-public/wishlist-view';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('wishlist.title'), robots: { index: false, follow: false } };
}

export default async function ShopWishlistPage({ params }: Props) {
  const shop = await getShop((await params).handle);
  if (!shop) notFound();
  const t = await getTranslations('ShopPublic');
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <h1 className={`text-2xl font-semibold ${css.heading}`}>{t('wishlist.title')}</h1>
      <WishlistView handle={shop.handle} />
    </div>
  );
}
