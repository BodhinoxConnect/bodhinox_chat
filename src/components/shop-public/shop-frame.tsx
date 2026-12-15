/**
 * The public shop's frame: theme colors and fonts as CSS variables, an
 * announcement bar, the header (logo or name, the shop's menu, cart), the
 * footer (text, links, store pages, contact details, social links) and a
 * floating WhatsApp chat button. Phone first: one compact header row with
 * the menu folded into a "Menu" button, a 44px tap target for every control.
 *
 * Each template picks its own header (logo centred with the menu below, logo
 * left with the menu inline, minimal with the search first, or a bold color
 * band) and footer (link columns, centred and minimal, or a dark band). The
 * frame also carries the template's product card and product page styles as
 * data attributes (data-card, data-product) for the grids and layouts inside.
 *
 * The frame is a CSS container, and the shop's components use container
 * breakpoints (@2xl, @3xl, @5xl), so the theme editor's phone and desktop
 * previews lay out exactly like the live shop at those widths.
 */
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Menu, Search, User } from 'lucide-react';
import type { PublicShop } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { POLICY_SLUGS, type ShopFooter, type ShopMenuLink, type ShopModuleId, type ShopModules } from '@/lib/commerce/shop-sections';
import { themeCssVars, type ResolvedShopTheme, type ShopLayout } from '@/lib/commerce/shop-templates';
import { CartButton } from './cart-button';
import { LiveBeacon } from './live-beacon';
import { PromoBar } from './promo-bar';
import { ReferralCapture } from './referral-capture';
import { SHOP_FONT_CLASSES } from './shop-fonts';
import { ModuleFloats, ModuleWindows, promoLines } from './shop-modules';
import { ShopSearch } from './shop-search';
import { ShopLink, type ShopT } from './shop-link';
import css from './shop.module.css';

export interface FrameShop {
  handle: string;
  name: string;
  theme: ResolvedShopTheme;
  logoUrl: string | null;
  whatsappPhone: string | null;
  menu: ShopMenuLink[];
  footer: ShopFooter;
  pages: Record<'about' | 'contact' | 'faq', boolean>;
  /** Chat button, promo bar, popups, tab bar and so on; left out, only the chat button. */
  modules?: ShopModules;
}

const navLink = 'rounded-[var(--shop-radius)] px-3 py-2 hover:bg-black/5';

/** Header colors per style: the band uses the brand color, the rest the surface or page color. */
const HEADER_TONE: Record<ShopLayout['header'], string> = {
  centered: 'border-b border-black/5 bg-[var(--shop-surface)]/95 backdrop-blur',
  inline: 'border-b border-black/5 bg-[var(--shop-surface)]/95 backdrop-blur',
  minimal: 'border-b border-black/5 bg-[var(--shop-bg)]/95 backdrop-blur',
  band: 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)] shadow-sm',
};

/** The builder's preview looks like the shop but leads nowhere. */
const stayHere = (event: MouseEvent) => { if ((event.target as HTMLElement).closest('a, button[type=submit]')) event.preventDefault(); };

export function ShopFrameView({ shop, t, children, preview = false, openModule = null, image }: {
  shop: FrameShop; t: ShopT; children: ReactNode; preview?: boolean;
  /** In the preview: the popup, age check or size guide to show open, inside the frame. */
  openModule?: ShopModuleId | null;
  /** An image ref to a URL; the builder passes its own, the shop uses its public image addresses. */
  image?: (ref: string | null) => string | null;
}) {
  const base = `/s/${shop.handle}`;
  const { layout } = shop.theme;
  const style = { ...themeCssVars(shop.theme), fontFamily: 'var(--shop-font-body)' } as CSSProperties;
  const social = [
    { href: shop.theme.social.instagram, label: 'Instagram' },
    { href: shop.theme.social.facebook, label: 'Facebook' },
    { href: shop.theme.social.youtube, label: 'YouTube' },
  ].filter((s): s is { href: string; label: string } => !!s.href);
  const menu = shop.menu.length ? shop.menu : [{ label: t('allProducts'), link: '/all' }];
  const pageLinks = (['about', 'contact', 'faq'] as const).filter((slug) => shop.pages[slug]).map((slug) => ({ label: t(`pages.${slug}`), link: `/pages/${slug}` }));
  const policyLinks = POLICY_SLUGS.map((slug) => ({ label: t(`pages.${slug}`), link: `/pages/${slug}` }));
  const contact = shop.footer.contact;
  const hasContact = !!(contact.phone || contact.email || contact.address || contact.hours);
  const searchIcon = shop.theme.style.search === 'icon';
  const searchFirst = layout.header === 'minimal';
  const promo = promoLines({ modules: shop.modules, t, preview });

  // The search icon sits beside the menu button in the centred header; elsewhere it joins the icons, and on the narrowest phones the account link moves into the menu to leave room for the shop's name.
  const accountInMenu = searchIcon && layout.header !== 'centered';
  const searchLink = searchIcon && (
    <Link href={`${base}/search`} aria-label={t('search.label')} className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5">
      <Search className="size-5" aria-hidden />
    </Link>
  );

  const logo = (
    <Link href={base} className="flex min-w-0 items-center gap-2" aria-label={t('home')}>
      {shop.logoUrl
        // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
        ? <img src={shop.logoUrl} alt={shop.name} className="h-9 w-auto max-w-[160px] object-contain" />
        : <span className={`truncate font-semibold ${layout.header === 'centered' ? 'text-xl @2xl:text-2xl' : 'text-lg'} ${css.heading}`}>{shop.name}</span>}
    </Link>
  );
  const menuFolded = (alwaysFolded: boolean) => (
    <details className={`relative ${alwaysFolded ? '' : '@3xl:hidden'}`}>
      <summary className="flex h-11 cursor-pointer list-none items-center gap-1 rounded-[var(--shop-radius)] px-3 hover:bg-black/5">
        <Menu className="size-5" aria-hidden /><span className="sr-only">{t('menu')}</span>
      </summary>
      <div className="absolute left-0 top-12 z-30 flex min-w-48 flex-col rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-2 text-[var(--shop-text)] shadow-lg ring-1 ring-black/10">
        {menu.map((item) => <ShopLink key={`${item.label}${item.link}`} link={item.link} base={base} className={`${navLink} flex min-h-11 items-center`}>{item.label}</ShopLink>)}
        {accountInMenu && <Link href={`${base}/account`} className={`${navLink} flex min-h-11 items-center @sm:hidden`}>{t('account.link')}</Link>}
      </div>
    </details>
  );
  const menuInline = (className: string) => (
    <div className={className}>
      {menu.map((item) => <ShopLink key={`${item.label}${item.link}`} link={item.link} base={base} className={navLink}>{item.label}</ShopLink>)}
    </div>
  );
  const icons = (
    <div className="flex items-center gap-1">
      {accountInMenu && searchLink}
      <Link href={`${base}/account`} aria-label={t('account.link')} className={`size-11 place-items-center rounded-full hover:bg-black/5 ${accountInMenu ? 'hidden @sm:grid' : 'grid'}`}>
        <User className="size-5" aria-hidden />
      </Link>
      <CartButton handle={shop.handle} label={t('cart')} />
    </div>
  );
  const search = (
    <ShopSearch handle={shop.handle} preview={preview}
      labels={{ label: t('search.label'), placeholder: t('search.placeholder'), submit: t('search.submit'), suggestions: t('search.suggestions'), noMatches: t('search.noMatches') }} />
  );

  let header: ReactNode;
  if (layout.header === 'centered') {
    // Menu button left, logo centred, account and cart right; on wide screens the menu sits on its own row below.
    header = (
      <>
        <div className="mx-auto grid h-14 max-w-[var(--shop-width)] grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 @2xl:h-20">
          <div className="flex items-center justify-self-start"><nav aria-label={t('menu')} className="text-sm">{menuFolded(false)}</nav>{searchLink}</div>
          {logo}
          <div className="justify-self-end">{icons}</div>
        </div>
        <nav aria-label={t('menu')} className="hidden border-t border-black/5 @3xl:block">
          {menuInline('mx-auto flex max-w-[var(--shop-width)] flex-wrap items-center justify-center gap-1 px-4 py-1 text-sm uppercase tracking-wide')}
        </nav>
      </>
    );
  } else if (searchFirst) {
    // Search is the header's main control: logo, search and cart in one row on wide screens; search on its own row on phones.
    header = (
      <div className="mx-auto flex max-w-[var(--shop-width)] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
        <nav aria-label={t('menu')} className="text-sm">{menuFolded(true)}</nav>
        {logo}
        {!searchIcon && <div className="order-last w-full @3xl:order-none @3xl:w-auto @3xl:flex-1">{search}</div>}
        <div className="ml-auto">{icons}</div>
      </div>
    );
  } else {
    // inline and band: logo left, the menu inline on wide screens, folded on phones.
    header = (
      <div className={`mx-auto flex max-w-[var(--shop-width)] items-center gap-3 px-4 ${layout.header === 'band' ? 'h-16 @2xl:h-20' : 'h-14 @2xl:h-16'}`}>
        {logo}
        <nav className="ml-auto flex items-center gap-1 text-sm" aria-label={t('menu')}>
          {menuInline(`hidden items-center gap-1 @3xl:flex ${layout.header === 'band' ? 'font-semibold' : ''}`)}
          {menuFolded(false)}
        </nav>
        {icons}
      </div>
    );
  }

  const footerLinks = [...shop.footer.links, ...pageLinks];
  const linkClass = 'inline-flex min-h-11 items-center hover:underline @2xl:min-h-9';
  const socialLinks = social.length > 0 && (
    <div className={`mt-3 flex flex-wrap items-center gap-2 ${layout.footer === 'centered' ? 'justify-center' : ''}`}>
      {social.map(({ href, label }) => (
        <a key={label} href={href} target="_blank" rel="noopener noreferrer nofollow"
          className="inline-flex h-11 items-center rounded-full border border-current/20 px-4 hover:bg-black/5">{label}</a>
      ))}
    </div>
  );
  const contactBlock = hasContact && (
    <address className="flex flex-col gap-1 not-italic">
      <p className="font-semibold">{t('contactTitle')}</p>
      {contact.phone && <a href={`tel:${contact.phone.replace(/[^+0-9]/g, '')}`} className="hover:underline">{contact.phone}</a>}
      {contact.email && <a href={`mailto:${contact.email}`} className="break-all hover:underline">{contact.email}</a>}
      {contact.address && <p className="whitespace-pre-line opacity-80">{contact.address}</p>}
      {contact.hours && <p className="opacity-80">{contact.hours}</p>}
    </address>
  );

  const footer = layout.footer === 'centered' ? (
    <footer data-part="footer" className="border-t border-black/5">
      <div className="mx-auto flex max-w-3xl flex-col items-center gap-4 px-4 py-10 text-center text-sm">
        <p className={`text-lg font-semibold ${css.heading}`}>{shop.name}</p>
        <p className="whitespace-pre-line opacity-80">{shop.footer.text ?? t('footerNote')}</p>
        <ul className="flex flex-wrap justify-center gap-x-4">
          {[...footerLinks, ...policyLinks].map((item) => (
            <li key={`${item.label}${item.link}`}><ShopLink link={item.link} base={base} className={linkClass}>{item.label}</ShopLink></li>
          ))}
        </ul>
        {contactBlock}
        {socialLinks}
      </div>
    </footer>
  ) : (
    // columns, or the dark band (page text color as the background: the template's text/background pair keeps its contrast).
    <footer data-part="footer" className={layout.footer === 'dark' ? 'bg-[var(--shop-text)] text-[var(--shop-bg)]' : 'border-t border-black/5 bg-[var(--shop-surface)]'}>
      <div className="mx-auto grid max-w-[var(--shop-width)] gap-6 px-4 py-8 text-sm @2xl:grid-cols-2 @5xl:grid-cols-4">
        <div>
          <p className={`font-semibold ${css.heading}`}>{shop.name}</p>
          <p className="mt-1 whitespace-pre-line opacity-80">{shop.footer.text ?? t('footerNote')}</p>
          {socialLinks}
        </div>
        {footerLinks.length > 0 && (
          <ul className="flex flex-col">
            {footerLinks.map((item) => (
              <li key={`${item.label}${item.link}`}><ShopLink link={item.link} base={base} className={linkClass}>{item.label}</ShopLink></li>
            ))}
          </ul>
        )}
        <ul className="flex flex-col">
          {policyLinks.map((item) => (
            <li key={item.link}><ShopLink link={item.link} base={base} className={linkClass}>{item.label}</ShopLink></li>
          ))}
        </ul>
        {contactBlock}
      </div>
    </footer>
  );

  return (
    <div style={style} className={`shop-a11y @container ${preview ? 'relative' : ''} min-h-screen bg-[var(--shop-bg)] text-[var(--shop-text)] ${SHOP_FONT_CLASSES}`}
      data-template={shop.theme.template} data-header={layout.header} data-card={layout.card} data-product={layout.product} data-footer={layout.footer}
      data-preview={preview || undefined} onClickCapture={preview ? stayHere : undefined}>
      <a href="#shop-main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-[var(--shop-radius)] focus:bg-[var(--shop-surface)] focus:px-4 focus:py-3 focus:text-sm focus:font-medium">{t('skipToContent')}</a>
      {/* One bar above the header: the rotating lines when they are on, else the announcement. */}
      {promo ? <PromoBar lines={promo} base={base} /> : shop.theme.announcement && (
        <p data-part="announcement" className={`px-4 py-2 text-center text-xs font-medium @2xl:text-sm ${layout.header === 'band'
          ? 'bg-[var(--shop-accent)] text-[var(--shop-on-accent)]' : 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'}`}>
          {shop.theme.announcement}
        </p>
      )}
      <header data-part="header" className={`sticky top-0 z-20 ${HEADER_TONE[layout.header]}`}>{header}</header>
      {!searchFirst && !searchIcon && <div className="mx-auto max-w-[var(--shop-width)] px-4 pt-3">{search}</div>}
      {/* --shop-lead and --shop-tail pull a full-width first or last section up to the header and down to the footer. */}
      <main id="shop-main" tabIndex={-1}
        className={`mx-auto max-w-[var(--shop-width)] px-4 pb-24 pt-4 outline-none [--shop-tail:-6rem] @2xl:pt-6 ${searchFirst || searchIcon
          ? '[--shop-lead:-1rem] @2xl:[--shop-lead:-1.5rem]' : '@2xl:[--shop-lead:-0.75rem]'}`}>{children}</main>
      {footer}
      <ModuleFloats modules={shop.modules} handle={shop.handle} whatsappPhone={shop.whatsappPhone} t={t} preview={preview} />
      <ModuleWindows modules={shop.modules} handle={shop.handle} image={image ?? ((ref) => themeImageUrl(shop.handle, ref))} t={t} preview={preview} openModule={openModule} />
    </div>
  );
}

export async function ShopFrame({ shop, children }: { shop: PublicShop; children: ReactNode }) {
  const t = await getTranslations('ShopPublic');
  const consent = { title: t('consent.title'), text: t('consent.text'), accept: t('consent.accept'), decline: t('consent.decline') };
  return <ShopFrameView shop={shop} t={t as unknown as ShopT}><ReferralCapture handle={shop.handle} labels={consent} /><LiveBeacon handle={shop.handle} />{children}</ShopFrameView>;
}
