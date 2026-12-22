// /s/<handle>/wishlist: what this visitor saved for later: the list in their browser (wishlist-store.ts) and, for a signed-in
// buyer, the one kept with their contact, where checkout moves the browser's. Never indexed and never cached.
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getShop } from '@/components/shop-public/load';
import { WishlistView } from '@/components/shop-public/wishlist-view';
import css from '@/components/shop-public/shop.module.css';
import { readAsCustomer } from '@/lib/commerce/shop-customer';
import { CUSTOMER_COOKIE } from '@/lib/commerce/shop-customer-cookie';
import { listWishlistTx } from '@/lib/commerce/wishlist';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('wishlist.title'), robots: { index: false, follow: false } };
}

export default async function ShopWishlistPage({ params }: Props) {
  const shop = await getShop((await params).handle);
  if (!shop) notFound();
  const token = (await cookies()).get(CUSTOMER_COOKIE)?.value;
  const kept = token ? await readAsCustomer(shop.handle, token, (tx, customer) => listWishlistTx(tx, customer.accountId, customer.contactId)) : null;
  const t = await getTranslations('ShopPublic');
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <h1 className={`text-2xl font-semibold ${css.heading}`}>{t('wishlist.title')}</h1>
      <WishlistView handle={shop.handle} kept={kept?.customer ? kept.value.items.map((item) => item.variantId) : []} />
    </div>
  );
}
