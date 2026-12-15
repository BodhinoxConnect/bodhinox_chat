/** The owner's own sections on the shop's pages: the home page's, and those under a product, a list of products or the cart. */
import { getLocale, getTranslations } from 'next-intl/server';
import { loadShopPageSections, type ShopHome } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

/** What the sections are drawn from, out of one loaded page. */
export async function sectionContext(home: ShopHome): Promise<SectionContext> {
  const { shop } = home;
  return {
    base: `/s/${shop.handle}`, handle: shop.handle, theme: shop.theme, currency: shop.currency, locale: await getLocale(),
    products: home.products, categories: home.categories, tree: home.tree, collections: home.collections, bestSellers: home.bestSellers,
    whatsappPhone: shop.whatsappPhone, contact: shop.footer.contact,
    image: (ref) => themeImageUrl(shop.handle, ref), t: await getTranslations('ShopPublic') as unknown as ShopT,
  };
}

export async function PageSections({ handle, page }: { handle: string; page: 'product' | 'catalogue' | 'cart' }) {
  const loaded = await loadShopPageSections(handle, page);
  if (!loaded?.sections.length) return null;
  return <div className="mt-8 [--shop-lead:0px] @2xl:mt-12"><ShopSectionsView sections={loaded.sections} ctx={await sectionContext(loaded)} under /></div>;
}
