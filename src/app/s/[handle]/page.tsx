import type { Metadata, ResolvingMetadata } from 'next';
import { notFound } from 'next/navigation';
import { homeListing } from '@/lib/commerce/shop-listing';
import { listingMetadata } from '@/lib/commerce/shop-seo';
import { sectionContext } from '@/components/shop-public/page-sections';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { ShopSectionsView } from '@/components/shop-public/shop-sections';
import { isShopHandleFormat, loadShopHome } from '@/lib/commerce/public-shop';

export const dynamic = 'force-dynamic';

// Store Batch 6: the home page's own canonical and og:url (the layout sets the rest; it cannot set these without every page inheriting them).
export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }, parent: ResolvingMetadata): Promise<Metadata> {
  const { handle } = await params;
  if (!isShopHandleFormat(handle)) return {};
  const [home, parentData, link] = await Promise.all([loadShopHome(handle), parent, shopLinker(handle)]);
  if (!home) return {};
  const path = `/s/${handle}`;
  return listingMetadata(homeListing(home.content, home.shop.theme), { handle, path, parent: parentData, url: link(path) });
}

export default async function ShopHomePage({ params }: { params: Promise<{ handle: string }> }) {
  const home = await loadShopHome((await params).handle);
  if (!home) notFound();
  return <ShopSectionsView sections={home.content.sections} ctx={await sectionContext(home)} title={home.shop.name} />;
}
