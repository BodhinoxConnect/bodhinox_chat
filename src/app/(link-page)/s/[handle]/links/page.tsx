import type { CSSProperties } from 'react';
import type { Metadata, ResolvedMetadata, ResolvingMetadata } from 'next';
import Link from '@/components/shop-public/shop-nav';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { LinkPageAnchor } from '@/components/shop-public/link-page-anchor';
import { LinkPageGallery } from '@/components/shop-public/link-page-gallery';
import { LINK_BUTTON_CLASSES, linkEdge, LinkPageVideo, videoTheme } from '@/components/shop-public/link-page-look';
import { getStandaloneLinkPage } from '@/components/shop-public/load';
import { PublicWebForm } from '@/components/web-forms/public-web-form';
import { loadPublicLinkPage } from '@/lib/commerce/link-page';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { loadPublicExtrasTx } from '@/lib/commerce/link-page-grid';
import { goPath, linkKey, productKey, SHOP_KEY } from '@/lib/commerce/link-page-keys';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { foreignPageHost } from '@/lib/commerce/shop-page-host';
import { listingMetadata } from '@/lib/commerce/shop-seo';
import { webFormUrl } from '@/lib/web-forms/service';
import { previewVisit } from '@/lib/commerce/shop-preview-visit';
import { buttonLabels, ProductCard, ProductGrid } from '@/components/shop-public/product-card';
import type { ShopT } from '@/components/shop-public/shop-link';
import css from '@/components/shop-public/shop.module.css';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: Props, parent: ResolvingMetadata): Promise<Metadata> {
  const { handle } = await params;
  const page = await loadPublicLinkPage(handle) ?? (linkPageV2Enabled() ? await getStandaloneLinkPage(handle) : null);
  const meta: Metadata = { title: (await getTranslations('ShopPublic.linkPage'))('title'), description: page?.bio ?? undefined };
  const own = page?.listing;
  // Backlog 307: the seller's own title, description and picture. Never through a preview link. robots stays the layout's.
  if (!page || !own || !(own.seo_title || own.seo_description || own.image) || (await previewVisit(handle)) !== null) return meta;
  const above = await parent;
  const path = `/s/${handle}/links`;
  return { ...meta, ...listingMetadata({ title: own.seo_title, description: own.seo_description, image: own.image }, {
    // The layout of a page without a shop sets no openGraph to carry over; without a title Next would put the app's name there.
    handle, path, parent: { ...above, openGraph: above.openGraph ?? { type: 'website', siteName: page.shop.name, title: page.shop.name } } as ResolvedMetadata,
    name: page.shop.name, url: (await shopLinker(handle))(path),
  }) };
}

/**
 * /s/<handle>/links: the shop's link-in-bio page. Inside the shop layout, so a password or coming-soon shop shows its lock screen instead.
 * v2.4-e2, only while LINK_PAGE_V2_ENABLED is on: every link, Visit shop and featured product goes through the click redirect
 * (/links/go/<key>), the Instagram grid shows below the links (when on and refreshed within 72 hours), and the chosen live web
 * form shows last (v2.4-f's own public form; on the shop's own address a button to it, since its API lives on the app's address).
 * fix-h, same switch: where no shop is open or locked, the page a workspace published by itself (no Visit shop, no products). It sits
 * in the (link-page) route group so its own layout, not the shop's, decides the frame.
 * Switch off: the page exactly as before.
 * Backlog 297: the look of the links and a video behind the page, only while the loader gives them (PAGE_DESIGN_ENABLED).
 * Backlog 302: the page's own gallery under the links, only while the loader gives one (LINK_PAGE_GALLERY_ENABLED).
 */
export default async function ShopLinksPage({ params }: Props) {
  const { handle } = await params;
  const v2 = linkPageV2Enabled();
  const page = await loadPublicLinkPage(handle, v2 ? loadPublicExtrasTx : undefined) ?? (v2 ? await getStandaloneLinkPage(handle) : null);
  if (!page) notFound();
  const standalone = page.standalone === true;
  const t = await getTranslations('ShopPublic.linkPage');
  const ts = await getTranslations('ShopPublic');
  const locale = await getLocale();
  const { shop } = page;
  const extras = v2 ? page.extras : undefined;
  const video = page.design?.video, { layout } = video ? videoTheme(shop.theme) : shop.theme;
  const look = page.design?.buttons;
  const linkClass = look ? LINK_BUTTON_CLASSES[look] : 'flex min-h-12 w-full items-center justify-center rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-4 py-3 text-sm font-semibold text-[var(--shop-primary)] hover:bg-[var(--shop-primary)] hover:text-[var(--shop-on-primary)]';
  const shopClass = 'flex min-h-12 w-full items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-4 py-3 text-sm font-semibold text-[var(--shop-on-primary)]';
  const onShopHost = extras?.formKey ? (await foreignPageHost()) !== null : false;
  // Through a preview link everything is looked at and nothing is sent.
  const looking = extras?.formKey ? (await previewVisit(handle)) !== null : false;
  const body = (
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-6 py-4 text-center">
      {shop.logoUrl
        // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
        ? <img src={shop.logoUrl} alt={shop.name} className="h-20 w-auto max-w-[240px] object-contain" />
        : null}
      <h1 className={`text-2xl font-semibold ${css.heading}`}>{shop.name}</h1>
      {page.bio && <p className="whitespace-pre-line opacity-80">{page.bio}</p>}
      <ul className="flex w-full flex-col gap-3" style={look === 'shadow' ? { '--link-edge': linkEdge(shop.theme, !!video) } as CSSProperties : undefined}>
        {page.links.map((link) => (
          <li key={link.url + link.label}>
            {v2
              ? <LinkPageAnchor href={goPath(handle, linkKey(link.url))} external className={linkClass}>{link.label}</LinkPageAnchor>
              : <a href={link.url} target="_blank" rel="noopener noreferrer nofollow" className={linkClass}>
                  {link.label}
                </a>}
          </li>
        ))}
        {!standalone && <li>
          {v2
            ? <LinkPageAnchor href={goPath(handle, SHOP_KEY)} className={shopClass}>{t('visitShop')}</LinkPageAnchor>
            : <Link href={`/s/${handle}`} className="flex min-h-12 w-full items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-4 py-3 text-sm font-semibold text-[var(--shop-on-primary)]">
                {t('visitShop')}
              </Link>}
        </li>}
      </ul>
      <LinkPageGallery items={page.gallery ?? []} labels={{ heading: t('galleryHeading'), picture: (n) => t('galleryPicture', { n }), video: (n) => t('galleryVideo', { n }) }} />
      {extras && extras.grid.length > 0 && (
        <section className="w-full" aria-labelledby="grid-heading">
          <h2 id="grid-heading" className="mb-3 text-lg font-semibold" style={{ fontFamily: 'var(--shop-font-heading)' }}>{t('gridHeading')}</h2>
          <ul className="grid grid-cols-3 gap-1">
            {extras.grid.map((tile, i) => (
              <li key={tile.mediaId}>
                <LinkPageAnchor href={goPath(handle, tile.key)} external={tile.external} className="block aspect-square overflow-hidden rounded-[var(--shop-radius)] bg-black/5">
                  {/* eslint-disable-next-line @next/next/no-img-element -- Instagram's own image address, refreshed by the worker */}
                  <img src={tile.previewUrl} alt={t('postAlt', { n: i + 1 })} loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
                </LinkPageAnchor>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!standalone && page.products.length > 0 && (
        <section className="w-full text-left" aria-labelledby="featured-heading">
          <h2 id="featured-heading" className={`mb-3 text-lg font-semibold ${css.heading}`}>{t('featured')}</h2>
          <ProductGrid columns={3} look={layout.look}>
            {page.products.map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={shop.currency}
              layout={layout} locale={locale} labels={{ soldOut: ts('soldOut'), from: ts('from'), ...buttonLabels(ts as unknown as ShopT, layout) }}
              {...(v2 ? { trackedHref: goPath(handle, productKey(p.id)) } : {})} />)}
          </ProductGrid>
        </section>
      )}
      {extras?.formKey && !looking && (
        <section className="w-full text-left" aria-label={t('formHeading')}>
          {onShopHost
            ? <a href={webFormUrl(extras.formKey)} target="_blank" rel="noopener noreferrer" className={shopClass}>{t('formOpen')}</a>
            : <div className="flex justify-center"><PublicWebForm formKey={extras.formKey} /></div>}
        </section>
      )}
    </div>
  );
  return video ? <LinkPageVideo src={video} phones={page.design?.phones === true} theme={shop.theme} labels={{ pause: ts('backVideo.pause'), play: ts('backVideo.play') }}>{body}</LinkPageVideo> : body;
}
