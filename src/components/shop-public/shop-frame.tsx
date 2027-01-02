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
import Link from '@/components/shop-public/shop-nav';
import { getTranslations } from 'next-intl/server';
import { ChevronDown, Heart, Menu, Search, User } from 'lucide-react';
import type { PublicShop } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { opensMenu, showsPicture } from '@/lib/commerce/shop-menu';
import type { ShopLocale } from '@/lib/commerce/shop-languages';
import { moduleOf, showsAt, type ShopFooter, type ShopMenuLink, type ShopModuleId, type ShopModules, type ShopSection } from '@/lib/commerce/shop-sections';
import { readableOn, themeCssVars, type ResolvedShopTheme, type ShopLayout } from '@/lib/commerce/shop-templates';
import { SecondPictures } from './card-second';
import { CartButton } from './cart-button';
import { evenOf, inkOver, sectionLook } from './design';
import { DesignExtrasProvider } from './design-context';
import { LiveBeacon } from './live-beacon';
import { PromoBar } from './promo-bar';
import { ReferralCapture } from './referral-capture';
import { str } from './section-kit';
import { OwnFontFace } from './own-font-face';
import { SHOP_FONT_CLASSES } from './shop-fonts';
import { HEADING_LEVELS, TEXT_LEVELS, type ShopDesign } from '@/lib/commerce/shop-design';
import type { SectionContext } from './section-kit';
import { ShopFooterView } from './shop-footer';
import { HeaderBar, HomeLogo, MenuDrop, MenuFold } from './shop-header';
import { MenuWords, PictureCard, WidePanel } from './shop-menu-parts';
import { ModuleFloats, ModuleWindows, promoLines } from './shop-modules';
import { ShopSearch } from './shop-search';
import { ShopLink, type ShopT } from './shop-link';
import css from './shop.module.css';
import frame from './shop-frame.module.css';

export interface FrameShop {
  languages?: ShopLocale[];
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
  /** The product page leaves out the stock line. */
  stockOff?: boolean;
  /** The home page's first section that is not hidden, for a header that lies over it. Left out, the header is the usual one. */
  lead?: ShopSection | null;
}

const NAV_LINK = 'rounded-[var(--shop-radius)] px-3 py-2 hover:bg-black/5';
/** What a round button of the header gets to show its words instead of its icon on wide screens. */
const WORDED = '@5xl:flex @5xl:w-auto @5xl:items-center @5xl:px-3 @5xl:text-sm';

/** Header colors per style: the band uses the brand color, the rest the surface or page color. */
const HEADER_TONE: Record<ShopLayout['header'], string> = {
  centered: 'border-b border-black/5 bg-[var(--shop-surface)]/95 backdrop-blur',
  inline: 'border-b border-black/5 bg-[var(--shop-surface)]/95 backdrop-blur',
  minimal: 'border-b border-black/5 bg-[var(--shop-bg)]/95 backdrop-blur',
  band: 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)] shadow-sm',
};

/** A header over the home page's first section: the color of its words, whether a picture is under it, and where the section makes room for it. */
interface Over { text: string; picture: boolean; room: 'inside' | 'slides' | 'box' }

/**
 * The section has to run to the screen's edges at every width with a picture or color of its own; anything else keeps the usual header.
 * What it looks like is decided by shop-sections.tsx and design.ts, so this follows the same choices.
 */
function headerOver(s: ShopSection | null | undefined, theme: ResolvedShopTheme, image: (ref: string | null) => string | null, preview: boolean): Over | null {
  if (!s || s.hidden || s.style?.width !== 'full' || (s.style.show ?? 'all') !== 'all') return null;
  const look = sectionLook(s.style, theme.colors, { picture: image(s.style.backImage ?? null), full: true, box: false, inside: false });
  // The words the owner colored, else white on a picture and the readable one on the main color.
  const words = s.style.textColor, { shadeLook, textPlace, align } = s.settings;
  // Dark words on a light layer, where it reaches up to the header: not one that fades out from below, as under words at the bottom.
  const low = s.type !== 'blocks' && !(s.type === 'banner' && align === 'center') && (!textPlace || textPlace === 'auto' || textPlace === 'bottom');
  const up = shadeLook === 'even' || shadeLook === 'above' || ((!shadeLook || shadeLook === 'auto') && !low);
  const onPicture = words ?? ((up && inkOver(s.settings, s.type === 'blocks' ? undefined : evenOf(s.settings, s.type === 'slideshow' && !low ? 'slide' : 'tile'))) || '#ffffff');
  const onPrimary = words ?? String(look.style?.['--shop-on-primary'] ?? readableOn(theme.colors.primary));
  const box: Over | null = look.backed ? { text: String(look.style?.['--shop-text']), picture: look.pictured, room: 'box' } : null;
  // With room at its sides a section's own picture or color ends before the screen's edge.
  if (s.style.roomLeft || s.style.roomRight) return box;
  if (s.type === 'banner') {
    const style = s.settings.style === 'auto' || !s.settings.style ? theme.layout.hero : s.settings.style;
    const src = image(str(s.settings, 'image') ?? theme.banner);
    // A picture alone has no layer that the header's words could be read on.
    if (src && s.settings.press === 'picture' && !str(s.settings, 'backVideo')) return box;
    if ((src && style === 'full') || str(s.settings, 'backVideo')) return { text: onPicture, picture: true, room: 'inside' };
    // Beside its picture a banner stands on a card; otherwise it has the main color, unless the section has a color behind it.
    if (!look.backed && !(src && style === 'split')) return { text: onPrimary, picture: false, room: 'inside' };
  } else if (s.type === 'slideshow') {
    // With their words under the pictures the slides have no box for the header to lie on.
    if (s.settings.wordsAt === 'below') return null;
    // Nor does a slide that is a picture alone.
    if (s.settings.press === 'all' && s.items.some((i) => !str(i, 'heading') && !str(i, 'text') && !str(i, 'buttonLabel'))) return box;
    const slides = s.items.filter((i) => preview || image(str(i, 'image')) || str(i, 'heading'));
    const pictures = slides.filter((i) => image(str(i, 'image'))).length;
    if (!pictures) return { text: onPrimary, picture: false, room: 'slides' };
    // Slides without a picture have the main color: the same words have to read on all of them.
    return pictures === slides.length || onPrimary === onPicture ? { text: onPicture, picture: true, room: 'slides' } : null;
  } else if (s.type === 'blocks' && (image(str(s.settings, 'image')) || str(s.settings, 'backVideo'))) return { text: onPicture, picture: true, room: 'inside' };
  return box;
}

/**
 * The same on the pages that are not the home page (`design.header.over`): the frame does not know what they start with, so the box around a
 * page's first sections says it, and shop-frame.module.css finds it there. Undefined when the header stays the usual one.
 */
export function leadAttributes(sections: ShopSection[], { theme, image, preview = false, now }: Pick<SectionContext, 'theme' | 'image' | 'preview' | 'now'>) {
  if (!theme.design?.header?.over) return undefined;
  const over = headerOver(sections.find((s) => !s.hidden && (now === undefined || showsAt(s, now))), theme, image, preview);
  if (!over) return undefined;
  const light = readableOn(over.text) === '#000000';
  return { 'data-lead': over.room, 'data-lead-words': light ? 'light' : 'dark', 'data-lead-picture': (over.picture && light) || undefined };
}

/** The classes that turn on the rules of the shop's own design (shop-frame.module.css, shop.module.css), each only for what is set. */
function designClasses(design: ShopDesign | undefined): string {
  if (!design) return '';
  const { text = {}, header, news, window: windows, panel, pill, cart, find, summary } = design;
  const names = [design.main && frame.ownMain, design.second && frame.ownSecond, design.second && !design.second.fill && frame.bareSecond, header && (header.height || header.logoSize || header.logoPhone || header.logo || header.menu) && `${frame.ownBar} ${css.ownBar}`,
    design.options && frame.ownOptions, design.circles && frame.ownCircles, design.fields && frame.ownFields,
    windows && frame.ownWindow, (windows?.fill || windows?.text) && frame.paintWindow, panel && frame.ownPanel, (panel?.fill || panel?.text) && frame.paintPanel,
    (header?.shotShape || header?.shotCorners !== undefined) && frame.ownShot,
    pill && frame.ownPill, (pill?.fill || pill?.text) && frame.paintPill,
    find && frame.ownFind, summary && frame.ownSummary, (summary?.fill || summary?.text) && frame.paintSummary,
    cart?.lineGap && frame.cartGap, cart?.divide && frame.cartDivide, cart?.priceFont && frame.cartPrices,
    cart?.nameCaps && frame.cartCaps, (cart?.pictureCorners !== undefined || cart?.pictureBorder !== undefined) && frame.ownCart, design.icons && frame.ownIcons, design.stars?.color && frame.ownStars, design.footer && frame.ownFooter, (news?.size || news?.letterCase || news?.spacing || news?.fill || news?.text) && frame.ownNews,
    ...TEXT_LEVELS.map((level) => (text[`${level}Size`] || text[`${level}Leading`] || text[`${level}Spacing`] || HEADING_LEVELS.some((l) => l === level && (text[`${l}Font`] || text[`${l}Case`]))) && css[`${level}Text`])].filter(Boolean);
  return names.length ? ` ${names.join(' ')}` : '';
}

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
  // The browser's own boxes and lists follow the shop's background, not the visitor's dark mode.
  const style = { ...themeCssVars(shop.theme), fontFamily: 'var(--shop-font-body)', colorScheme: readableOn(shop.theme.colors.background) === '#ffffff' ? 'dark' : 'light' } as CSSProperties;
  // A link still without its words (in the builder, while it is typed) is not drawn.
  const menu: ShopMenuLink[] = shop.menu.length ? shop.menu.map((m) => ({ ...m, under: m.under?.filter((u) => u.label) })) : [{ label: t('allProducts'), link: '/all' }];
  const folds = menu.some(opensMenu);
  const searchIcon = shop.theme.style.search === 'icon', searchBar = shop.theme.style.search === 'bar';
  const searchFirst = layout.header === 'minimal';
  const imageOf = image ?? ((ref: string | null) => themeImageUrl(shop.handle, ref));
  const over = shop.theme.style.headerOver === 'first' ? headerOver(shop.lead, shop.theme, imageOf, preview) : null;
  const promo = promoLines({ modules: shop.modules, t, preview });

  const own = shop.theme.design?.header ?? {};
  const navLink = own.menuSize || own.menuCase ? `${NAV_LINK} ${frame.letters}` : NAV_LINK;
  // Where the logo and the menu stand: the look's way, unless the shop chose for itself.
  const centered = !searchFirst && (own.logo ?? (layout.header === 'centered' ? 'center' : 'left')) === 'center';
  const asked = own.menu ?? (centered ? 'below' : 'right');
  // The middle is taken by a logo that stands there.
  const menuAt = centered && asked === 'center' ? 'below' : asked;

  // The search icon sits beside the menu button in the centred header; elsewhere it joins the icons, and on the narrowest phones the account link moves into the menu to leave room for the shop's name.
  // So it does beside a menu button on the right of a logo in the middle, where all the icons are on one side.
  const searchWithIcons = searchIcon && (own.searchSide ? own.searchSide === 'right' : !centered), searchAtStart = searchIcon && !searchWithIcons;
  const accountInMenu = searchWithIcons || (searchIcon && !centered) || (centered && own.phoneMenu === 'right');
  // Words instead of icons, from the width where they fit; what is read out starts with the words that are seen.
  const worded = own.tools === 'words', toolIcon = worded ? 'size-5 @5xl:hidden' : 'size-5', toolBox = worded ? ` ${WORDED}${own.toolSize ? ` ${frame.toolLetters}` : ''}` : '';
  const toolWords = (words: string) => worded && <span className="hidden @5xl:inline">{words}</span>;
  const searchLink = searchIcon && (
    <Link href={`${base}/search`} aria-label={t(worded ? 'search.title' : 'search.label')} className={`grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5${toolBox}`}>
      <Search className={toolIcon} aria-hidden />{toolWords(t('search.title'))}
    </Link>
  );

  const ownLogo = own.logoSize || own.logoPhone;
  const logoLook = ownLogo ? `${frame.logo} w-auto object-contain` : 'h-9 w-auto max-w-[160px] object-contain';
  // Only a header that can be see-through has a use for it.
  const lightLogo = shop.logoUrl && (over || own.over) ? imageOf(own.lightLogo ?? null) : null;
  const logoLink = (
    <Link href={base} className="flex min-w-0 items-center gap-2" aria-label={t('home')}>
      {shop.logoUrl
        // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
        ? <img src={shop.logoUrl} alt={shop.name} className={lightLogo ? `${logoLook} ${frame.logoUsual}` : logoLook} />
        : <span className={`truncate font-semibold ${centered ? 'text-xl @2xl:text-2xl' : 'text-lg'} ${css.heading}`}>{shop.name}</span>}
      {/* eslint-disable-next-line @next/next/no-img-element -- as above */}
      {lightLogo && <img src={lightLogo} alt={shop.name} className={`${logoLook} ${frame.logoLight}`} />}
    </Link>
  );
  // In the builder every page but the home page says that it has no first section (null).
  const logo = own.logoHome ? <HomeLogo home={base} shownHome={preview ? shop.lead !== null : undefined} name={shop.name}>{logoLink}</HomeLogo> : logoLink;
  const opened = own.openSize ? `${navLink} ${frame.opened}` : navLink;
  // Under a link that opens, the link itself comes first, so its own page stays in reach.
  const linksUnder = (item: ShopMenuLink) => [item, ...(item.under ?? [])].map((u, i) => (
    <ShopLink key={i} link={u.link} base={base} className={`${opened} flex min-h-11 shrink-0 items-center ${i ? '' : 'font-semibold'}`}><MenuWords link={i ? u : { label: u.label }} /></ShopLink>
  ));
  const pictureOf = (item: ShopMenuLink, className: string) => showsPicture(item) && item.picture
    && <PictureCard picture={item.picture} src={imageOf(item.picture.image)} name={item.label} base={base} className={className} />;
  // Where the button of the folded menu stands: these two usually have it near the right edge, before the icons; the others at the left one.
  const menuAtEnd = own.phoneMenu ? own.phoneMenu === 'right' : !centered && !searchFirst;
  const menuFirst = own.phoneMenu === 'left' && !centered && !searchFirst, menuLast = menuAtEnd && (centered || searchFirst);
  const firstOpens = own.phoneLinks === 'first' ? menu.find(opensMenu) : undefined;
  const menuFolded = (alwaysFolded: boolean) => (
    <MenuFold className={`relative ${alwaysFolded ? '' : '@3xl:hidden'}`}>
      <summary className="flex h-11 cursor-pointer list-none items-center gap-1 rounded-[var(--shop-radius)] px-3 hover:bg-black/5">
        <Menu className="size-5" aria-hidden /><span className="sr-only">{t('menu')}</span>
      </summary>
      <div className={`absolute ${menuAtEnd ? 'right-0' : 'left-0'} top-12 z-30 flex min-w-48 flex-col rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-2 text-[var(--shop-text)] shadow-lg ring-1 ring-black/10${folds ? ` ${frame.folded} ${menuAtEnd && accountInMenu && !menuLast ? frame.beside : ''}` : ''}`}>
        {menu.map((item) => (opensMenu(item) ? own.phoneLinks === 'open' ? (
          <div key={`${item.label}${item.link}`} className="shrink-0">
            <ShopLink link={item.link} base={base} className={`${navLink} flex min-h-11 items-center`}><MenuWords link={item} /></ShopLink>
            <div className="mb-1 ml-3 flex flex-col border-l border-current/15 pl-1">{linksUnder(item).slice(1)}{pictureOf(item, 'mx-3 my-2')}</div>
          </div>
        ) : (
          <details key={`${item.label}${item.link}`} open={item === firstOpens || undefined} className="group/fold shrink-0">
            <summary className={`${navLink} flex min-h-11 cursor-pointer list-none items-center justify-between gap-2`}>
              <span className="min-w-0"><MenuWords link={item} /></span><ChevronDown className="size-4 shrink-0 transition group-open/fold:rotate-180" aria-hidden />
            </summary>
            <div className="mb-1 ml-3 flex flex-col border-l border-current/15 pl-1">{linksUnder(item)}{pictureOf(item, 'mx-3 my-2')}</div>
          </details>
        ) : <ShopLink key={`${item.label}${item.link}`} link={item.link} base={base} className={`${navLink} flex min-h-11 items-center`}><MenuWords link={item} /></ShopLink>))}
        {accountInMenu && <Link href={`${base}/account`} className={`${navLink} flex min-h-11 items-center @sm:hidden`}>{t('account.link')}</Link>}
      </div>
    </MenuFold>
  );
  const menuInline = (className: string) => (
    <div className={className}>
      {menu.map((item) => (opensMenu(item) ? (
        <MenuDrop key={`${item.label}${item.link}`} label={<MenuWords link={item} />} wide={item.wide} className={navLink}>
          {item.wide ? <WidePanel links={linksUnder(item)} picture={pictureOf(item, 'w-64 shrink-0')} /> : <div className={`${frame.drop} flex flex-col rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-2 text-[var(--shop-text)] shadow-lg ring-1 ring-black/10`}>{linksUnder(item)}</div>}
        </MenuDrop>
      ) : <ShopLink key={`${item.label}${item.link}`} link={item.link} base={base} className={navLink}><MenuWords link={item} /></ShopLink>))}
    </div>
  );
  const icons = (
    <div className="flex items-center gap-1">
      {searchWithIcons && searchLink}
      <Link href={`${base}/account`} aria-label={t('account.link')} className={`size-11 place-items-center rounded-full hover:bg-black/5 ${accountInMenu ? 'hidden @sm:grid' : 'grid'}${toolBox}`}>
        <User className={toolIcon} aria-hidden />{toolWords(t('account.link'))}
      </Link>
      {/* A shop from before the builder had modules keeps its header until its owner sets one. */}
      {shop.modules && moduleOf(shop.modules, 'save_button').on && (
        <Link href={`${base}/wishlist`} prefetch={false} aria-label={t('wishlist.title')} className={`hidden size-11 place-items-center rounded-full hover:bg-black/5 @lg:grid${toolBox}`}>
          <Heart className={toolIcon} aria-hidden />{toolWords(t('wishlist.title'))}
        </Link>
      )}
      <CartButton handle={shop.handle} label={t('cart')} words={worded ? toolBox.trim() : undefined} dot={own.cartCount === 'dot'} paint={own.countFill || (own.countText && own.cartCount !== 'dot') ? frame.count : undefined} />
      {menuLast && <nav aria-label={t('menu')} className={`text-sm${searchFirst ? '' : ' @3xl:hidden'}`}>{menuFolded(searchFirst)}</nav>}
    </div>
  );
  const search = (
    <ShopSearch handle={shop.handle} preview={preview}
      labels={{ label: t('search.label'), placeholder: t('search.placeholder'), submit: t('search.submit'), suggestions: t('search.suggestions'), noMatches: t('search.noMatches') }} />
  );

  // A height of the shop's own is the least the row gets: a large logo, or a menu that needs two lines, still fits.
  const grows = own.height || ownLogo || own.menu || own.logo;
  const rowHeight = (least: string) => `${own.height ? frame.tall : least} py-1`;
  const bold = layout.header === 'band' ? 'font-semibold' : '';
  const rowColors = own.rowFill || own.rowText ? ` ${frame.menuRow}` : '';
  const menuBelow = menuAt === 'below' && (
    <nav aria-label={t('menu')} className={`hidden border-t border-black/5 @3xl:block${rowColors}`}>
      {menuInline(`mx-auto flex max-w-[var(--shop-width)] flex-wrap items-center ${centered ? 'justify-center' : 'justify-start'} gap-1 px-4 py-1 text-sm ${layout.header === 'centered' ? 'uppercase tracking-wide' : bold}`.trim())}
    </nav>
  );

  let header: ReactNode;
  if (centered) {
    // Menu button left, logo centred, account and cart right; on wide screens the menu sits on its own row below.
    header = (
      <>
        <div className={`mx-auto grid ${grows ? '' : 'h-14 '}max-w-[var(--shop-width)] grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 ${grows ? rowHeight('min-h-14 @2xl:min-h-20') : '@2xl:h-20'}`}>
          <div className="flex items-center justify-self-start">{(!menuLast || menuAt === 'left') && <nav aria-label={t('menu')} className="text-sm">{!menuLast && menuFolded(false)}{menuAt === 'left' && menuInline(`hidden flex-wrap items-center gap-1 @3xl:flex ${bold}`.trim())}</nav>}{searchAtStart && searchLink}</div>
          {logo}
          {menuAt === 'right' ? (
            <div className="flex items-center justify-self-end">
              <nav aria-label={t('menu')} className="hidden text-sm @3xl:block">{menuInline(`flex flex-wrap items-center justify-end gap-1 ${bold}`.trim())}</nav>{icons}
            </div>
          ) : <div className="justify-self-end">{icons}</div>}
        </div>
        {menuBelow}
      </>
    );
  } else if (searchFirst) {
    // Search is the header's main control: logo, search and cart in one row on wide screens; search on its own row on phones.
    header = (
      <div className={`mx-auto flex max-w-[var(--shop-width)] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2${own.height ? ` ${frame.tallWide}` : ''}`}>
        {!menuLast && <nav aria-label={t('menu')} className="text-sm">{menuFolded(true)}</nav>}
        {searchAtStart && searchLink}
        {logo}
        {searchBar && <div className="order-last w-full @3xl:order-none @3xl:w-auto @3xl:flex-1">{search}</div>}
        <div className="ml-auto">{icons}</div>
      </div>
    );
  } else {
    // inline and band: logo left, the menu inline on wide screens, folded on phones.
    const row = (
      <div className={`mx-auto flex max-w-[var(--shop-width)] items-center gap-3 px-4 ${layout.header === 'band' ? (grows ? rowHeight('min-h-16 @2xl:min-h-20') : 'h-16 @2xl:h-20') : grows ? rowHeight('min-h-14 @2xl:min-h-16') : 'h-14 @2xl:h-16'}`}>
        {menuFirst && <nav aria-label={t('menu')} className="-ml-3 -mr-2 text-sm @3xl:hidden">{menuFolded(false)}</nav>}
        {searchAtStart && searchLink}
        {logo}
        {/* With the button on the left this keeps the icons at the other edge wherever the links are not shown. */}
        {menuFirst && <span aria-hidden className={menuAt === 'below' ? 'ml-auto' : 'ml-auto @3xl:hidden'} />}
        {!(menuFirst && menuAt === 'below') && <nav className={`ml-auto ${menuFirst ? 'hidden @3xl:flex' : 'flex'} items-center gap-1 text-sm${menuAt === 'left' ? ' @3xl:ml-3 @3xl:mr-auto' : menuAt === 'center' ? ' @3xl:mx-auto' : ''}`} aria-label={t('menu')}>
          {menuAt !== 'below' && menuInline(`hidden items-center gap-1 @3xl:flex ${bold}`)}
          {!menuFirst && menuFolded(false)}
        </nav>}
        {icons}
      </div>
    );
    header = menuBelow ? <>{row}{menuBelow}</> : row;
  }
  if (own.phoneRow) header = (
    <>
      {header}
      <div className={`${frame.phoneRow} border-t border-black/5 @3xl:hidden${rowColors}`}>
        <nav aria-label={t('menuRow')} className={`flex overflow-x-auto p-1 text-sm [scrollbar-width:none]${bold ? ` ${bold}` : ''}`}>
          {menu.map((item) => <ShopLink key={`${item.label}${item.link}`} link={item.link} base={base} className={`${navLink} flex min-h-11 shrink-0 items-center whitespace-nowrap`}><MenuWords link={item} /></ShopLink>)}
        </nav>
      </div>
    </>
  );

  const { headerStick, cardHover } = shop.theme.style, { design, font } = shop.theme;
  const { over: elsewhere } = own;
  const bar = `${headerStick === 'no' ? 'relative' : 'sticky top-0'} z-20 ${HEADER_TONE[layout.header]}${own.fill ? ` ${frame.filled}` : ''}${own.fill || own.text ? ` ${frame.worded}` : ''}${own.border !== undefined || own.borderColor || own.lineWidth ? ` ${frame.lined}` : ''}${own.lineWidth ? ` ${frame.pageLine}` : ''}${headerStick === 'up' ? ` ${frame.comesBack}` : ''}`;
  const searchRow = !searchFirst && searchBar;

  return (
    <DesignExtrasProvider prices={design?.prices} emptyLink={design?.cart?.emptyLink} photos={design?.photos}
      optionLook={design?.options?.look} buyBar={design?.buyBar} starCount={design?.stars?.count} coupon={design?.cart?.coupon} cart={design?.cart}
      circles={design?.card?.view ? moduleOf(shop.modules, 'color_circles') : undefined} stockOff={shop.stockOff}>
    <div style={style} className={`shop-a11y @container ${preview ? 'relative' : ''} min-h-screen bg-[var(--shop-bg)] text-[var(--shop-text)] ${SHOP_FONT_CLASSES}${cardHover === 'lift' || cardHover === 'zoom' ? ` ${frame[cardHover]}` : ''}${designClasses(design)}${font.sub ? ` ${css.subFont}` : ''}${font.accent ? ` ${frame.accentFont}` : ''}`}
      data-template={shop.theme.template} data-header={layout.header} data-card={layout.card} data-product={layout.product} data-footer={layout.footer}
      data-preview={preview || undefined} onClickCapture={preview ? stayHere : undefined}>
      <OwnFontFace url={imageOf(shop.theme.ownFont?.file ?? null)} />
      <a href="#shop-main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-[var(--shop-radius)] focus:bg-[var(--shop-surface)] focus:px-4 focus:py-3 focus:text-sm focus:font-medium">{t('skipToContent')}</a>
      {/* One bar above the header: the rotating lines when they are on, else the announcement. */}
      {promo ? <PromoBar lines={promo} base={base} arrows={shop.modules?.promo_bar?.settings.arrows === 'yes'} seconds={design?.news?.seconds} /> : shop.theme.announcement && (
        <p data-part="announcement" className={`px-4 py-2 text-center text-xs font-medium @2xl:text-sm ${layout.header === 'band'
          ? 'bg-[var(--shop-accent)] text-[var(--shop-on-accent)]' : 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'}`}>
          {shop.theme.announcement}
        </p>
      )}
      {over || elsewhere || headerStick === 'up' ? <HeaderBar back={headerStick === 'up'} home={preview ? null : base} over={over && { text: over.text, room: over.room, shade: over.picture && readableOn(over.text) === '#000000', ...(lightLogo && readableOn(over.text) === '#ffffff' && { dark: true }) }} elsewhere={elsewhere} className={searchRow ? `${bar} ${frame.rowed}` : bar}>{header}</HeaderBar>
        : <header data-part="header" className={bar}>{header}</header>}
      {searchRow && <div className={`mx-auto max-w-[var(--shop-width)] px-4 pt-3${over || elsewhere ? ` ${frame.row}` : ''}`}>{search}</div>}
      {/* --shop-lead and --shop-tail pull a full-width first or last section up to the header and down to the footer. */}
      <main id="shop-main" tabIndex={-1}
        className={`mx-auto max-w-[var(--shop-width)] px-4 pb-24 pt-4 outline-none [--shop-tail:-6rem] @2xl:pt-6 ${searchFirst || !searchBar
          ? '[--shop-lead:-1rem] @2xl:[--shop-lead:-1.5rem]' : '@2xl:[--shop-lead:-0.75rem]'}`}><SecondPictures on={cardHover === 'second'}>{children}</SecondPictures></main>
      <ShopFooterView shop={shop} base={base} t={t} preview={preview} />
      <ModuleFloats modules={shop.modules} handle={shop.handle} whatsappPhone={shop.whatsappPhone} t={t} preview={preview} />
      <ModuleWindows modules={shop.modules} handle={shop.handle} image={imageOf} t={t} preview={preview} openModule={openModule} />
    </div>
    </DesignExtrasProvider>
  );
}

export async function ShopFrame({ shop, children }: { shop: PublicShop; children: ReactNode }) {
  const t = await getTranslations('ShopPublic');
  const consent = { title: t('consent.title'), text: t('consent.text'), accept: t('consent.accept'), decline: t('consent.decline') };
  const now = new Date().getTime();
  return <ShopFrameView shop={{ ...shop, lead: shop.leads?.find((s) => showsAt(s, now)) }} t={t as unknown as ShopT}><ReferralCapture handle={shop.handle} labels={consent} />{!shop.preview && <LiveBeacon handle={shop.handle} />}{children}</ShopFrameView>;
}
