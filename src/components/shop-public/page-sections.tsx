/** The owner's own sections on the shop's pages: the home page's, and those over and under a product, a list of products or the cart. */
import { getLocale, getTranslations } from 'next-intl/server';
import { loadShopPageSections, type ShopHome } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { foreignPageHost } from '@/lib/commerce/shop-page-host';
import type { SectionForm } from '@/lib/commerce/shop-section-data';
import { chatOnLeft, showsAt, type DesignedPage } from '@/lib/commerce/shop-sections';
import { webFormUrl } from '@/lib/web-forms/service';
import { leadAttributes } from './shop-frame';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';
import type { ExtraContext } from './shop-sections-new';

/** On the shop's own address a form opens on the app's, where its answers are taken. */
async function formsHere(forms: Record<string, SectionForm>): Promise<ExtraContext['forms']> {
  if (!Object.keys(forms).length || (await foreignPageHost()) === null) return forms;
  return Object.fromEntries(Object.entries(forms).map(([id, form]) => [id, { ...form, url: webFormUrl(form.key) }]));
}

/** What the sections are drawn from, out of one loaded page. */
export async function sectionContext(home: ShopHome): Promise<ExtraContext> {
  const { shop } = home;
  return {
    ...(home.forms && { forms: await formsHere(home.forms) }),
    ...(home.posts && { posts: home.posts }),
    ...(shop.visitorWords && { visitorWords: shop.visitorWords }),
    ...(shop.preview && { previewVisit: true }),
    base: `/s/${shop.handle}`, handle: shop.handle, shopName: shop.name, timeZone: shop.timeZone, theme: shop.theme, currency: shop.currency, locale: await getLocale(),
    products: home.products, categories: home.categories, tree: home.tree, collections: home.collections, bestSellers: home.bestSellers, newest: home.newest, reviews: home.reviews, now: Date.now(), ownCss: 'home', chatLeft: chatOnLeft(shop.modules),
    whatsappPhone: shop.whatsappPhone, contact: shop.footer.contact,
    image: (ref) => themeImageUrl(shop.handle, ref), t: await getTranslations('ShopPublic') as unknown as ShopT,
  };
}

/** `design`: the page design made for this product or list. `above`: the sections over the page's main part; left out, those under it. */
export async function PageSections({ handle, page, design = null, above = false }: { handle: string; page: DesignedPage; design?: string | null; above?: boolean }) {
  const loaded = await loadShopPageSections(handle, page, design);
  const ctx = loaded && await sectionContext(loaded);
  const sections = loaded?.sections.filter((s) => !s.hidden && !!s.above === above && showsAt(s, ctx!.now!));
  if (!ctx || !sections?.length) return null;
  ctx.ownCss = page;
  const lead = above ? leadAttributes(sections.filter((s) => !s.visitors), ctx) : undefined;
  // With sections for some visitors alone there may be nothing in here, and then it takes no room either.
  const room = sections.every((s) => s.visitors) ? '[&:has(>[data-spacing]:empty)]:hidden ' : '';
  // Over the main part only the page's top can be reached, under it only its end.
  return <div {...lead} className={room + (above ? 'mb-8 [--shop-tail:0px] @2xl:mb-12' : 'mt-8 [--shop-lead:0px] @2xl:mt-12')}><ShopSectionsView sections={sections} ctx={ctx} under /></div>;
}
