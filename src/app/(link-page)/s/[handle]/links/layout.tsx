// /s/<handle>/links: the frame of the link page. Where the shop is open or locked this is the shop's own layout, unchanged (its
// header, or its lock screen). fix-h, only while LINK_PAGE_V2_ENABLED is on: where there is no such shop, a link page published
// by itself gets a plain themed frame, never indexed (free pages of outside links on the app's address). Anything else is the
// plain 404. The page sits in a route group because a layout under src/app/s/[handle] would wrap it in the shop's 404.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import ShopLayout, { generateMetadata as shopMetadata } from '@/app/s/[handle]/layout';
import { LinkPageFrame } from '@/components/shop-public/link-page-frame';
import { getShopGate, getStandaloneLinkPage } from '@/components/shop-public/load';
import { ShopHostProvider } from '@/components/shop-public/shop-nav';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { foreignPageHost } from '@/lib/commerce/shop-page-host';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

const standalonePage = async (handle: string) => (linkPageV2Enabled() ? getStandaloneLinkPage(handle) : null);

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { handle } = await params;
  if (await getShopGate(handle)) return shopMetadata({ params });
  const robots = { index: false, follow: false };
  const page = await standalonePage(handle);
  return page ? { title: { absolute: page.shop.name, template: `%s | ${page.shop.name}` }, robots } : { robots };
}

export default async function LinkPageLayout({ children, params }: Props & { children: ReactNode }) {
  const { handle } = await params;
  if (await getShopGate(handle)) return <ShopLayout params={params}>{children}</ShopLayout>;
  const page = await standalonePage(handle);
  if (!page) notFound();
  return (
    <ShopHostProvider handle={handle} custom={(await foreignPageHost()) !== null}>
      <LinkPageFrame shop={page.shop}>{children}</LinkPageFrame>
    </ShopHostProvider>
  );
}
