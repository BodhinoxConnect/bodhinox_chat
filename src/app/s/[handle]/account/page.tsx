// /s/<handle>/account: the buyer's account on the public shop (store plan Phase 5).
// Signed out: phone and a code on WhatsApp or by SMS. Signed in: this buyer's own orders in
// this shop, newest first. Personal, so never indexed and never cached.
import type { Metadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { AccountHome } from '@/components/shop-public/account-orders';
import { AccountSignIn } from '@/components/shop-public/account-sign-in';
import { getShop } from '@/components/shop-public/load';
import { PageSections } from '@/components/shop-public/page-sections';
import { listOrdersTx, readAsCustomer } from '@/lib/commerce/shop-customer';
import { accountPage, CUSTOMER_COOKIE } from '@/lib/commerce/shop-customer-cookie';
import { moduleOf } from '@/lib/commerce/shop-sections';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<{ page?: string | string[] }> };

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('ShopPublic'))('account.title'), robots: { index: false, follow: false } };
}

export default async function ShopAccountPage({ params, searchParams }: Props) {
  const { handle } = await params;
  const shop = await getShop(handle);
  if (!shop) notFound();
  const page = accountPage((await searchParams).page);
  const result = await readAsCustomer(handle, (await cookies()).get(CUSTOMER_COOKIE)?.value, (tx, customer) => listOrdersTx(tx, customer, page));
  if (!result) notFound();
  return (
    <>
      <PageSections handle={handle} page="account" above />
      {result.customer
        ? <AccountHome handle={shop.handle} phoneMasked={result.customer.phoneMasked} data={result.value} locale={await getLocale()} timeZone={shop.timeZone} />
        : <AccountSignIn handle={shop.handle} available={shop.ordering.otp} otpBySms={shop.ordering.otpBySms} otpByBoth={shop.ordering.otpByBoth} />}
      {moduleOf(shop.modules, 'save_button').on && (
        <p className="mx-auto mt-4 w-full max-w-2xl">
          <Link href={`/s/${shop.handle}/wishlist`} prefetch={false} className="inline-flex min-h-11 items-center text-sm underline underline-offset-4">
            {(await getTranslations('ShopPublic'))('wishlist.view')}
          </Link>
        </p>
      )}
      <PageSections handle={handle} page="account" />
    </>
  );
}
