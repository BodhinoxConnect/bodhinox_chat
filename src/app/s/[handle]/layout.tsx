// /s/<handle>: a workspace's public shop (store plan Phase 1). Anyone can open
// it and search engines may index it; it shows only the shop's settings and
// published products. An unknown, unpublished, suspended or downgraded shop is
// the plain 404.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { CartWatcher } from '@/components/shop-public/browse-beacon';
import { ShopFrame } from '@/components/shop-public/shop-frame';
import { getShopGate } from '@/components/shop-public/load';
import { ShopLock } from '@/components/shop-public/shop-lock';
import { VisitStart } from '@/components/shop-public/shop-visitors';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { shouldReportBrowse } from '@/lib/commerce/browse-reminder-config';
import { absoluteUrl } from '@/lib/commerce/shop-seo';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const gate = await getShopGate((await params).handle);
  if (!gate) return { robots: { index: false, follow: false } };
  const shop = gate.shop;
  // A locked shop shows only its name and is never indexed.
  if (gate.state !== 'open') return { title: { absolute: shop.name }, robots: { index: false, follow: false } };
  const description = shop.theme.subheadline ?? shop.theme.headline ?? undefined;
  // Store Batch 6: absolute image addresses (work with or without a root metadataBase). No canonical or og:url here: every page
  // below would inherit them; the home, product, category and collection pages set their own.
  const image = shop.bannerUrl ?? shop.logoUrl;
  const imageUrl = image ? absoluteUrl(image) : undefined;
  const icon = themeImageUrl(shop.handle, shop.theme.design?.tab?.picture ?? null) ?? shop.logoUrl;
  return {
    // absolute: a seller's shop never carries the app's own name in the tab.
    title: { absolute: shop.name, template: `%s | ${shop.name}` },
    description,
    robots: { index: true, follow: true },
    icons: icon ? { icon } : undefined,
    openGraph: { title: shop.name, description, type: 'website', siteName: shop.name, images: imageUrl },
    twitter: { card: imageUrl ? 'summary_large_image' : 'summary', title: shop.name, description, images: imageUrl },
  };
}

export default async function ShopLayout({ children, params }: Props & { children: ReactNode }) {
  const gate = await getShopGate((await params).handle);
  if (!gate) notFound();
  if (gate.state !== 'open') return <ShopLock shop={gate.shop} mode={gate.state} message={gate.message} />;
  const { handle, visitorWords } = gate.shop;
  // v1.4-b: a signed-in buyer's cart is reported from every page, since a listing or the account page can fill it too.
  const watch = shouldReportBrowse((await headers()).get('cookie'));
  return <ShopFrame shop={gate.shop}>{watch && <CartWatcher handle={handle} />}{visitorWords ? <><VisitStart handle={handle} words={visitorWords} />{children}</> : children}</ShopFrame>;
}
