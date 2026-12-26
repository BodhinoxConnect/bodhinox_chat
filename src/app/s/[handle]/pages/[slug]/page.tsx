import type { Metadata, ResolvingMetadata } from 'next';
import { getLocale, getTranslations } from 'next-intl/server';
import type { ShopT } from '@/components/shop-public/shop-link';
import { LandingPage } from '@/components/shop-public/landing-page';
import { PageSections, sectionContext } from '@/components/shop-public/page-sections';
import { leadAttributes } from '@/components/shop-public/shop-frame';
import { ShopPageView } from '@/components/shop-public/shop-page';
import { ShopSectionsView } from '@/components/shop-public/shop-sections';
import { loadShopCustomPage, loadShopPage } from '@/lib/commerce/public-shop';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { sectionsListing } from '@/lib/commerce/shop-listing';
import { notFoundOrRedirect } from '@/lib/commerce/shop-not-found';
import type { AddressQuery } from '@/lib/commerce/shop-paths';
import { listingMetadata } from '@/lib/commerce/shop-seo';
import { isPageSlug, pagesOn } from '@/lib/commerce/shop-sections';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string; slug: string }>; searchParams: Promise<AddressQuery> };

export async function generateMetadata({ params }: Props, parent: ResolvingMetadata): Promise<Metadata> {
  const { handle, slug } = await params;
  if (!isPageSlug(slug)) {
    const own = await loadShopCustomPage(handle, slug);
    if (!own) return { robots: { index: false, follow: false } };
    const found = sectionsListing(own.page.sections);
    const { title, description, image } = own.page.seo;
    // The canonical address is the shop's own domain when it has one, as for a product.
    const path = `/s/${handle}/pages/${slug}`;
    return listingMetadata({ title: title ?? own.page.title, description: description ?? found.description, image: image ?? found.image },
      { handle, path, url: (await shopLinker(handle))(path), parent: await parent, name: own.shop.name });
  }
  // The owner's own title wins over the general word.
  const pages = slug === 'about' || slug === 'contact' || slug === 'faq' ? (await loadShopPage(handle))?.content.pages : null;
  const own = pages && (slug === 'about' ? pages.about : slug === 'contact' ? pages.contact : pages.faq).title;
  return { title: own ?? (await getTranslations('ShopPublic'))(`pages.${slug}`), alternates: { canonical: (await shopLinker(handle))(`/s/${handle}/pages/${slug}`) } };
}

export default async function ShopStorePage({ params, searchParams }: Props) {
  const { handle, slug } = await params;
  const elsewhere = async () => notFoundOrRedirect(handle, `/pages/${slug}`, await searchParams);
  if (!isPageSlug(slug)) {
    // A page the shop built itself comes before its redirect rules.
    const own = await loadShopCustomPage(handle, slug);
    if (!own) return elsewhere();
    const ctx = await sectionContext(own), { frame } = own.page;
    const sections = <ShopSectionsView sections={own.page.sections} ctx={ctx} title={own.page.title} />;
    if (frame) return <LandingPage frame={frame} shop={own.shop} t={(await getTranslations('ShopPublic')) as unknown as ShopT}>{sections}</LandingPage>;
    const lead = leadAttributes(own.page.sections.filter((s) => !s.visitors), ctx);
    return lead ? <div {...lead}>{sections}</div> : sections;
  }
  const data = await loadShopPage(handle);
  if (!data) return elsewhere();
  const on = pagesOn(data.content);
  // About, Contact and FAQ exist only when the shop wrote them; the policy pages always exist.
  if ((slug === 'about' || slug === 'contact' || slug === 'faq') && !on[slug]) return elsewhere();
  const t = await getTranslations('ShopPublic');
  const content = { ...data.content, pages: { ...data.content.pages, about: { ...data.content.pages.about, image: themeImageUrl(handle, data.content.pages.about.image) } } };
  return (
    <>
      <PageSections handle={handle} page={slug} above />
      <ShopPageView slug={slug} base={`/s/${handle}`} content={content} facts={data.facts} shopName={data.shop.name} t={t as unknown as ShopT}
        locale={await getLocale()} contactDetails={!!(content.footer.contact.phone || content.footer.contact.email || content.footer.contact.address || content.footer.contact.hours)} />
      <PageSections handle={handle} page={slug} />
    </>
  );
}
