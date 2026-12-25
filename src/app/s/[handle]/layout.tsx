// /s/<handle>: a workspace's public shop (store plan Phase 1). Anyone can open
// it and search engines may index it; it shows only the shop's settings and
// published products. An unknown, unpublished, suspended or downgraded shop is
// the plain 404.

import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { CartWatcher } from '@/components/shop-public/browse-beacon';
import { ShopFrame } from '@/components/shop-public/shop-frame';
import { ShopHostProvider } from '@/components/shop-public/shop-nav';
import { getShopGate } from '@/components/shop-public/load';
import { PreviewBar } from '@/components/shop-public/preview-bar';
import { ShopLock } from '@/components/shop-public/shop-lock';
import { VisitStart } from '@/components/shop-public/shop-visitors';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { shopBranding } from '@/lib/commerce/shop-branding-config';
import { shouldReportBrowse } from '@/lib/commerce/browse-reminder-config';
import { foreignPageHost } from '@/lib/commerce/shop-page-host';
import { absoluteUrl } from '@/lib/commerce/shop-seo';

export const dynamic = 'force-dynamic';
/** A shop has its own colors: a visitor's dark mode must not turn its boxes and scroll bar dark. */
export const viewport: Viewport = { colorScheme: 'light' };

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const gate = await getShopGate((await params).handle);
  if (!gate) return { robots: { index: false, follow: false } };
  const shop = gate.shop;
  // v1.4-g: without a shop icon Next falls back to the app's own; the media route serves the logo of a locked shop too.
  const icon = shop.unbranded ? shopBranding({ unbranded: true, handle: shop.handle, logo: shop.theme.logo, logoPublic: true }).iconUrl! : null;
  // A locked shop shows only its name and is never indexed. Unbranded, it also drops the root description, which names the app.
  if (gate.state !== 'open')
    return { title: { absolute: shop.name }, robots: { index: false, follow: false }, ...(icon ? { description: null, icons: { icon } } : {}) };
  const description = shop.theme.subheadline ?? shop.theme.headline ?? undefined;
  // Store Batch 6: absolute image addresses (work with or without a root metadataBase). No canonical or og:url here: every page
  // below would inherit them; the home, product, category and collection pages set their own.
  const image = shop.bannerUrl ?? shop.logoUrl;
  const imageUrl = image ? absoluteUrl(image) : undefined;
  // The tab picture the seller chose, else the logo; an unbranded shop's own icon (above) wins.
  const tabIcon = themeImageUrl(shop.handle, shop.theme.design?.tab?.picture ?? null) ?? shop.logoUrl;
  return {
    // absolute: a seller's shop never carries the app's own name in the tab.
    title: { absolute: shop.name, template: `%s | ${shop.name}` },
    description,
    robots: shop.preview ? { index: false, follow: false } : { index: true, follow: true },
    icons: icon ? { icon } : tabIcon ? { icon: tabIcon } : undefined,
    openGraph: { title: shop.name, description, type: 'website', siteName: shop.name, images: imageUrl },
    twitter: { card: imageUrl ? 'summary_large_image' : 'summary', title: shop.name, description, images: imageUrl },
  };
}

export default async function ShopLayout({ children, params }: Props & { children: ReactNode }) {
  const gate = await getShopGate((await params).handle);
  if (!gate) notFound();
  const requestHeaders = await headers();
  // v1.4-f: on the shop's own address every link inside the shop is written without /s/<handle>. Read from the Host, which the gate
  // above has matched with this shop: a marker header can come from the client on a path that skips the proxy.
  const host = { handle: gate.shop.handle, custom: (await foreignPageHost()) !== null };
  if (gate.state !== 'open') return <ShopHostProvider {...host}><ShopLock shop={gate.shop} mode={gate.state} message={gate.message} /></ShopHostProvider>;
  // v1.4-b: a signed-in buyer's cart is reported from every page, since a listing or the account page can fill it too.
  const watch = !gate.shop.preview && shouldReportBrowse(requestHeaders.get('cookie'));
  return (
    <ShopHostProvider {...host}>
      {gate.shop.preview && <PreviewBar handle={gate.shop.handle} base={host.custom ? '' : `/s/${gate.shop.handle}`} timeZone={gate.shop.timeZone} />}
      <ShopFrame shop={gate.shop}>
        {watch && <CartWatcher handle={gate.shop.handle} />}
        {gate.shop.visitorWords ? <><VisitStart handle={gate.shop.handle} words={gate.shop.visitorWords} />{children}</> : children}
      </ShopFrame>
    </ShopHostProvider>
  );
}
