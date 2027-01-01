/**
 * The public shop at /s/<handle> (store plan Phase 1).
 *
 * Anyone can browse a published shop: its settings, published products with
 * priced, live variants, and the categories that hold them. Nothing else of
 * the workspace is read for a visitor: no contacts, orders, prices of draft
 * products or archived variants. The handle is resolved through the fixed
 * SECURITY DEFINER lookup resolve_public_shop (published shops only); all
 * other work runs in withTenant(role 'owner') on the worker client after the
 * storefront plan feature and the suspension check, so an unpublished,
 * suspended or downgraded shop is the same plain "not found".
 *
 * The cart lives in the visitor's browser. Placing an order needs a known
 * contact, by one of two paths, and both end in an ordinary storefront
 * session (storefront.ts), so pricing, stock holds, coupons, COD and
 * Razorpay are unchanged:
 * - a one-time code sent on WhatsApp with the shop's approved authentication
 *   template, or by SMS with its DLT code template (v2.3-c, SHOP_SMS_CODE_ENABLED)
 *   (shop_otp_challenges; only an HMAC of the code is stored), or
 * - "Order on WhatsApp": the cart is saved under a six-character code
 *   (shop_cart_codes) and the buyer sends "ORDER <CODE>" to the shop's
 *   number; the inbound job claims it for the sender and replies with the
 *   checkout link (handleShopCartCode).
 *
 * Every send is an outbound intent (dispatchOnce). Logs carry codes only,
 * never a phone number, a one-time code or cart contents.
 */
import { productVideo, type ProductVideo } from './catalogue/product-video';
import { productCardsEnabled } from '@/lib/flows/product-cards-flag';
import { createHmac, hkdfSync, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { cache } from 'react';
import { AuthError } from '@/lib/auth/errors';
import { hashToken } from '@/lib/auth/csrf';
import { enforceAuthRateLimit, giveBackAuthRateLimits, takeAuthRateLimits, type AuthRateLimit } from '@/lib/auth/service';
import { findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { workspaceTimezone } from '@/lib/analytics/range';
import { createAdminClient } from '@/lib/data/admin';
import { getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { shopSmsCodesEnabled } from '@/lib/sms/config';
import { contactIndianMobile } from '@/lib/sms/render';
import { sendSms } from '@/lib/sms/send';
import { readySmsCodeVariable } from '@/lib/sms/templates';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError, sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { assertTemplateOnNumber } from '@/lib/whatsapp/sender-config';
import type { MessageTemplate } from '@/types';
import { collectionProductIds, collectionProductPage } from './catalogue/collections';
import { COLLECTION_SORTS, readStoredRules, type CollectionKind, type CollectionMatch, type CollectionSort } from './catalogue/collection-rules';
import { queueAbandonedCartTx } from './cart-followups';
import { loadShopAccessTx, visitorMayEnterTx } from './shop-access';
import { STOCK_ALERT_CODE_HOURS, stockAlertMessage } from './stock-alerts';
import { currencyExponent, minorFromDb } from './money';
import { loadProductReviews, loadShopReviews, type ProductReviews, type ShopReviews } from './review-data';
import { CART_LIMITS, normaliseCart, type CartLine } from './pricing';
import { pickSuggestions, SUGGESTION_LIMIT } from './bought-together';
import { loadAutoDiscountsTx } from './auto-discount-rules';
import { offerRules, offersFor, type OfferRule, type ShopCod, type ShopOffer } from './shop-offers';
import { readShopKey } from './shop-paths';
import { pageDesignEnabled, withoutPageDesign } from './page-design-config';
import { readThemeSettings, resolveTheme, SHOP_HANDLE, type ResolvedShopTheme } from './shop-templates';
import { allSections, contentOf, designFor, drawnContent, isCustomPageSlug, listOff, pagesOn, partIsOn, PRODUCT_SORTS, readShopContent, reviewParts, reviewsKey, shownBlocks, shownLinks, showsAt, type ShopCustomPage, type ShopContent, type DesignedPage, type ListPage, type ListPart, type ProductPage, type ShopFooter, type ShopMenuLink, type ShopModules, type ShopSection } from './shop-sections';
import { shopCached } from './shop-cache';
import { loadSectionForms, loadSectionPosts, type SectionForm, type SectionPost } from './shop-section-data';
import type { ShopLocale } from './shop-languages';
import { allowedPicks, hasPicks, optionGroups, readPagesShown, readPicks, type ListFacets, type ListPicks, type ListPicksQuery } from './shop-list-filter';
import type { SearchWords } from './shop-insights-rules';
import { shopBaseUrlTx } from './shop-base-url';
import { shopUnbrandedTx } from './shop-branding';
import { shownFooter } from './shop-menu';
import { shopImageUrl, themeImageUrl } from './shop-images';
import {
  countProducts, LIST_PAGE_SIZE, listFacets, offsetProductIds, loadProductPage, loadProductsInOrder, loadProductsWith, pageProductIds, toPublicProduct,
  type ImageUrlStrategy, type ListFilter, type ListSort, type ProductWhere, type PublicProduct,
} from './shop-products';
import {
  assertStoreOpenTx, issueSessionTx, linkMessageText, loadCatalogueCategories, loadVariants, seededUuid,
  sendStorefrontText, STOREFRONT_TTL,
} from './storefront';
import { shopShownHere } from './shop-page-host';
import { drawPreview, previewIn, previewVisit, type PreviewVisit } from './shop-preview-visit';
import { deriveStorefrontToken, isStorefrontTokenFormat, shopCheckoutUrl, storefrontTokenHash } from './storefront-token';
import { isUuid, loadPricingSettings, onlinePaymentReady, StoreError } from './store-settings';
import { lookupReferralCodeTx } from './referrals';
import { loadHomeBestSellers } from './shop-best-sellers';
import type { CartEstimate } from './cart-estimate';

// ---------------------------------------------------------------------------
// Resolving a shop

export const isShopHandleFormat = (value: unknown): value is string => typeof value === 'string' && SHOP_HANDLE.test(value);

/** The workspace of a published shop, or null. */
export async function resolvePublicShop(handle: string): Promise<string | null> {
  if (!isShopHandleFormat(handle)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text FROM resolve_public_shop(${handle})`;
  return hit?.account_id ?? null;
}

/**
 * Tenant work for an anonymous visitor: worker client, owner role, the plan feature and the suspension check first,
 * then the shop's access mode (Phase 8: a "coming soon" shop, or a password shop without the visitor's cookie, is
 * the plain 404 for everything it does). `gate` is 'inbound' for a WhatsApp message claiming a saved cart (no
 * browser, so only "coming soon" refuses it) and 'none' for the lock screen and the logo it shows.
 */
export function inShopTenant<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>, gate: 'visitor' | 'inbound' | 'none' = 'visitor'): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await requireFeature(tx, accountId, 'storefront');
    await requireSendingAllowed(tx, accountId);
    if (gate !== 'none' && !(await visitorMayEnterTx(tx, accountId, gate))) throw new StoreError('not_found');
    return work(tx);
  }, getWorkerPrisma());
}

/** A refusal that means "this shop is not open to the public" (the page shows a plain 404). */
export function isShopHidden(error: unknown): boolean {
  return error instanceof PlanLimitError || (error instanceof StoreError && (error.code === 'not_found' || error.code === 'feature_unavailable'))
    || (error instanceof AuthError && error.status === 403);
}

/** Run `work` for a published shop; null when the handle does not resolve or the shop is hidden. */
export async function withPublicShop<T>(handle: string, work: (tx: TenantTransaction, accountId: string) => Promise<T>,
  gate: 'visitor' | 'none' = 'visitor'): Promise<T | null> {
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  try {
    return await inShopTenant(accountId, (tx) => work(tx, accountId), gate);
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// What a visitor sees

export interface PublicShop {
  handle: string;
  name: string;
  currency: string | null;
  pricesIncludeTax: boolean;
  theme: ResolvedShopTheme;
  /** Image URLs the page can load: an https URL as stored, or our own media route. */
  logoUrl: string | null;
  bannerUrl: string | null;
  /** wa.me digits for the chat button, when the shop set its number. */
  whatsappPhone: string | null;
  /** otpBySms (v2.3-c): the code comes by SMS, not on WhatsApp. otpByBoth: by SMS where that is possible, else (a number outside India) on WhatsApp. */
  ordering: { otp: boolean; whatsapp: boolean; otpBySms?: true; otpByBoth?: true };
  /** Checkout configured and on: the cart can be ordered. */
  checkoutOpen: boolean;
  /** Top menu, footer and which store pages exist (theme editor, Phase 2). */
  menu: ShopMenuLink[];
  footer: ShopFooter;
  pages: Record<'about' | 'contact' | 'faq', boolean>;
  /** Switched parts of the shop: chat button, popup, phone tab bar and so on (theme editor). */
  modules?: ShopModules;
  /** The owning workspace's time zone (IANA name only): order dates and times on the shop are shown in it. */
  timeZone: string;
  /** The sections that can be the home page's first one, by their dates, only when the header lies over it. */
  leads?: ShopSection[];
  /** The not-found page has sections. Said here, with what the layout reads anyway: Next draws that page's element with every page of the shop. */
  missing?: true;
  /** The product page leaves out the stock line, and so does the window of options on the cards. */
  stockOff?: true;
  /** The campaign words that sections for some visitors ask for, in small letters; left out when every section is for everyone. */
  visitorWords?: string[];
  /** The languages a visitor can have the shop's own words in, the shop's first; left out: as the app is set. */
  languages?: ShopLocale[];
  /** v1.4-g: no Bodhinox name on this shop's pages. Present only when true. */
  unbranded?: boolean;
  /** A preview link's draft: nothing can be ordered or sent, and nothing is counted. Present only when true. */
  preview?: true;
}

export type { PublicProduct } from './shop-products';

interface StorefrontRow {
  handle: string; template: string; theme: unknown; whatsapp_config_id: string | null; whatsapp_phone: string | null;
  otp_template_id: string | null; otp_sms_template_id: string | null; document: unknown;
}

async function loadStorefrontRow(tx: TenantTransaction, accountId: string): Promise<StorefrontRow | null> {
  const [row] = await tx.$queryRaw<StorefrontRow[]>`
    SELECT handle, template, theme, whatsapp_config_id::text AS whatsapp_config_id, whatsapp_phone, otp_template_id::text AS otp_template_id,
      otp_sms_template_id::text AS otp_sms_template_id, document
    FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  const draft = row && previewIn(tx);
  return draft ? { ...row, template: draft.template, theme: draft.theme, document: contentOf(draft) } : row ?? null;
}

/** v2.3-c: the DLT template by which this shop's codes go as SMS; null: on WhatsApp. */
const smsCodeTemplate = (row: CodeRow): string | null => (shopSmsCodesEnabled() ? row.otp_sms_template_id : null);
type CodeRow = Pick<StorefrontRow, 'whatsapp_config_id' | 'otp_template_id' | 'otp_sms_template_id'>;

/**
 * The ways this shop can send a buyer's code. With an SMS template: what works now, so a shop whose SMS cannot go does not offer it. Without one (or
 * with the switch off): on WhatsApp once number and template are chosen, as before.
 */
export async function shopCodeWays(tx: TenantTransaction, accountId: string, row: CodeRow): Promise<{ sms: boolean; whatsapp: boolean }> {
  const template = smsCodeTemplate(row);
  if (!template) return { sms: false, whatsapp: !!row.otp_template_id && !!row.whatsapp_config_id };
  return { sms: !!(await readySmsCodeVariable(tx, accountId, template)), whatsapp: !!(await usableWhatsAppSender(tx, accountId, row)) };
}

/** A product image of this shop as its public URL (the one image URL helper module: shop-images.ts). */
const publicImage = (handle: string): ImageUrlStrategy => (image) => shopImageUrl(handle, image.id);

/** The shop row, its settings and published content, read for a visitor (cached with the shop's pages). */
export async function loadPublicShopTx(tx: TenantTransaction, accountId: string): Promise<PublicShop | null> {
  return (await loadPublicShopWithContent(tx, accountId))?.shop ?? null;
}

/**
 * The first section in view and, before it, those that are only there for a while: which one it is now is decided when the page is drawn.
 * One for some visitors is not among them, as the server cannot know whether it is there.
 */
function firstOnes(sections: ShopSection[]): ShopSection[] {
  const shown = sections.filter((s) => !s.hidden && !s.visitors);
  const always = shown.findIndex((s) => !s.style?.from && !s.style?.until);
  return always < 0 ? shown : shown.slice(0, always + 1);
}

/** The shop and its published content (sections, menu, footer, pages). */
export async function loadPublicShopWithContent(tx: TenantTransaction, accountId: string): Promise<{ shop: PublicShop; content: ShopContent } | null> {
  const row = await loadStorefrontRow(tx, accountId);
  if (!row) return null;
  const theme = resolveTheme(row.template, pageDesignEnabled() ? row.theme : withoutPageDesign(readThemeSettings(row.theme)));
  // Colors that follow the palette are its colors from here on.
  const content = drawnContent(readShopContent(row.document), theme.colors);
  const aimed = allSections(content).flatMap((s) => (s.hidden ? [] : s.visitors ?? []));
  const settings = await loadPricingSettings(tx, accountId);
  const [account] = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${accountId}::uuid`;
  const codes = await shopCodeWays(tx, accountId, row);
  const shop: PublicShop = {
    handle: row.handle, name: settings?.storefront_title || account?.name || row.handle, currency: settings?.currency ?? null,
    pricesIncludeTax: settings?.prices_include_tax ?? true, theme,
    logoUrl: themeImageUrl(row.handle, theme.logo), bannerUrl: themeImageUrl(row.handle, theme.banner),
    whatsappPhone: row.whatsapp_phone,
    ordering: { otp: codes.sms || codes.whatsapp, whatsapp: !!row.whatsapp_phone && !!row.whatsapp_config_id,
      ...(codes.sms && { otpBySms: true as const, ...(codes.whatsapp && { otpByBoth: true as const }) }) },
    checkoutOpen: !!settings?.checkout_enabled,
    menu: shownLinks(content.menu, content.customPages), footer: shownFooter(content.footer, content.customPages), pages: pagesOn(content), modules: content.modules,
    timeZone: await workspaceTimezone(tx, accountId),
    ...(theme.style.headerOver === 'first' && { leads: firstOnes(content.sections) }),
    ...(content.pageSections?.missing?.some((s) => !s.hidden) && { missing: true as const }),
    ...(content.languages && { languages: content.languages }),
    ...(content.productPage?.off?.includes('stock') && { stockOff: true as const }),
    ...(aimed.length && { visitorWords: [...new Set(aimed.flatMap(({ words = [] }) => words.map((word) => word.toLowerCase())))] }),
    ...(await shopUnbrandedTx(tx, accountId) ? { unbranded: true } : {}),
    ...(previewIn(tx) && { preview: true as const, ordering: { otp: false, whatsapp: false }, checkoutOpen: false }),
  };
  return { shop, content };
}

/** Products a page shows: published, with at least one priced live variant. Images as public URLs. */
function loadProducts(tx: TenantTransaction, accountId: string, handle: string, where: ProductWhere): Promise<PublicProduct[]> {
  return loadProductsWith(tx, accountId, where, publicImage(handle));
}

// ---------------------------------------------------------------------------
// Cached visitor pages (store Batch 6, speed)

/**
 * A visitor page's data: the gate first (every request, never cached), then `load` through the shop's data cache (shop-cache.ts:
 * keyed by name, account, handle and every argument; tag shop:<accountId>; about SHOP_CACHE_SECONDS). `load` must read only what
 * its arguments name and return plain JSON. null when the shop is not open to this visitor. Without a name nothing is kept: for views
 * that a visitor puts together, which are too many to keep (rareView).
 */
export async function withPublicShopData<A extends unknown[], R>(handle: string, name: string | null,
  load: (tx: TenantTransaction, accountId: string, handle: string, ...args: A) => Promise<R>, ...args: A): Promise<R | null> {
  const gate = await gateState(handle);
  if (!gate?.open) return null;
  const { accountId } = gate;
  const visit = await previewVisit(handle);
  // A draft never goes through the cache that other visitors read.
  if (visit) return inPreview(visit, (tx) => load(tx, accountId, handle, ...args));
  const read = (...a: A) => withTenant({ accountId, role: 'owner' }, (tx) => load(tx, accountId, handle, ...a), getWorkerPrisma());
  return name === null ? read(...args) : shopCached(`${name}@${gate.version}`, accountId, handle, read, ...args);
}

/** A list narrowed by the visitor, or further down than its first page. */
export const rareView = (picks: ListPicks, after: string | null, shown: number): boolean => hasPicks(picks) || after !== null || shown > 1;

/**
 * Run read-only `work` for the shop this visitor sees: the published one, or the draft of their preview link (also of a shop that is
 * not published yet). `preview` says that the answer may not be kept for others. Nothing that writes may use this.
 */
export async function withShownShop<T>(handle: string, work: (tx: TenantTransaction, accountId: string, preview: boolean) => Promise<T>,
  gate: 'visitor' | 'none' = 'visitor'): Promise<T | null> {
  const visit = await previewVisit(handle);
  return visit ? inPreview(visit, (tx) => work(tx, visit.accountId, true)) : withPublicShop(handle, (tx, accountId) => work(tx, accountId, false), gate);
}

/** Work that reads the draft of a preview link in place of the live design. */
export const inPreview = <R>({ accountId, document }: PreviewVisit, work: (tx: TenantTransaction) => Promise<R>): Promise<R> =>
  withTenant({ accountId, role: 'owner' }, (tx) => { drawPreview(tx, document); return work(tx); }, getWorkerPrisma());

/** The shop row alone (the layout's header and theme, the lock screen), cached. */
function cachedShop(accountId: string, handle: string, version: number): Promise<PublicShop | null> {
  return shopCached(`shop@${version}`, accountId, handle, () => withTenant({ accountId, role: 'owner' }, (tx) => loadPublicShopTx(tx, accountId), getWorkerPrisma()));
}

/** What the home page's sections draw from: the published content, the products its sections show and the categories. */
export interface ShopHome {
  shop: PublicShop;
  content: ShopContent;
  /** The products every product section shows (each section's own first `limit`, asked in SQL), in catalogue order. */
  products: PublicProduct[];
  categories: Array<{ id: string; slug?: string | null; name: string }>;
  /** Category rows, for what shows a category's products (with its sub-categories'); with their names when a categories section has cards of its own. */
  tree: Array<{ id: string; slug?: string | null; parentId: string | null; name?: string }>;
  /** Published collections that "featured collection" sections name: address, title and product ids in order. */
  collections: Record<string, { slug: string; title: string; productIds: string[] }>;
  /** The ids of those products, the latest added first; [] when no section asks for that order. */
  newest: string[];
  /** "Best sellers" sections' products in sales rank order (shop-best-sellers.ts); [] when no such section is visible. */
  bestSellers: PublicProduct[];
  /** The shop's reviews that its sections show, by reviewsKey(); left out when none asks. */
  reviews?: Record<string, ShopReviews>;
  /** The live web forms its sections show, by id; left out when none asks. */
  forms?: Record<string, SectionForm>;
  /** The articles its sections of articles show, by postsKey(); left out when none asks. */
  posts?: Record<string, SectionPost[]>;
}

/** The most categories the category rows of the home page and the theme editor hold. */
export const CATEGORY_TREE_LIMIT = 500;

export async function loadCategoryTree(tx: TenantTransaction, accountId: string): Promise<Array<{ id: string; slug: string | null; parentId: string | null }>> {
  return (await loadNamedCategories(tx, accountId)).map(({ id, slug, parentId }) => ({ id, slug, parentId }));
}

async function loadNamedCategories(tx: TenantTransaction, accountId: string): Promise<Array<{ id: string; slug: string | null; parentId: string | null; name: string }>> {
  const rows = await tx.$queryRaw<{ id: string; slug: string | null; parent_id: string | null; name: string }[]>`SELECT id::text AS id, slug, parent_id::text AS parent_id, name
    FROM shop_categories WHERE account_id=${accountId}::uuid AND archived_at IS NULL ORDER BY position, name LIMIT ${CATEGORY_TREE_LIMIT}`;
  return rows.map((r) => ({ id: r.id, slug: r.slug, parentId: r.parent_id, name: r.name }));
}

/** The most products a featured collection or a products block shows. */
const ROW_LIMIT = 12;

/** A section's `limit` setting within its bounds. */
const sectionLimit = (value: unknown, fallback: number, max: number) => (typeof value === 'number' && Number.isInteger(value) ? Math.min(Math.max(value, 1), max) : fallback);

/**
 * The products each visible product section shows, asked one section at a time in SQL: a product grid its first `limit` in its
 * sort; a featured collection its collection's first `limit`, or its category's (with sub-categories) first `limit`, or
 * with neither the shop's first `limit`, each in its own order; a products block of a blank section the same. The union is
 * loaded once, in catalogue order, so the sections' own picking (pickProducts, pickCollectionProducts) finds exactly these.
 */
async function homeProductsTx(tx: TenantTransaction, accountId: string, handle: string, visible: ShopContent['sections']) {
  const wanted = new Set<string>();
  const collections: ShopHome['collections'] = {};
  const asked = new Set<string>();
  const addCollection = async (id: unknown): Promise<string[]> => {
    if (typeof id !== 'string' || !isUuid(id)) return [];
    // Asked once, also for one that is gone.
    const found = asked.has(id) ? null : await loadPublishedCollection(tx, accountId, { id });
    asked.add(id);
    if (found) collections[id] = { slug: found.slug, title: found.title, productIds: await collectionProductIds(tx, accountId, found.def, ROW_LIMIT) };
    return collections[id]?.productIds ?? [];
  };
  const addProduct = (id: unknown) => { if (typeof id === 'string' && isUuid(id)) wanted.add(id); };
  /** The products of a collection, of a category, or the shop's first ones. Asked once for each category and order, so many blocks with the same one cost one read. */
  const firstOf = new Map<string, string[]>();
  const sortOf = (from: ShopSection['settings']): ListSort => ((PRODUCT_SORTS as readonly string[]).includes(from.sort as string) ? from.sort as ListSort : 'featured');
  const addRow = async (from: ShopSection['settings']) => {
    const limit = sectionLimit(from.limit, 4, ROW_LIMIT);
    if (typeof from.collection === 'string' && isUuid(from.collection)) {
      for (const id of (await addCollection(from.collection)).slice(0, limit)) wanted.add(id);
      return;
    }
    // Nothing picked: the shop's first products, as the builder shows.
    const categoryId = typeof from.category === 'string' && isUuid(from.category) ? from.category : null;
    const sort = sortOf(from), key = `${sort} ${categoryId ?? ''}`;
    const ids = firstOf.get(key) ?? (await pageProductIds(tx, accountId, { sort, ...(categoryId && { categoryId, withChildren: true }) }, null, ROW_LIMIT)).ids;
    firstOf.set(key, ids);
    for (const id of ids.slice(0, limit)) wanted.add(id);
  };
  for (const s of visible) {
    // loadProducts keeps only published products of this workspace, so a product picked here and later hidden simply does not come back.
    if (s.type === 'featured_product') addProduct(s.settings.product);
    else if (s.type === 'lookbook') s.items.forEach((item) => addProduct(item.product));
    else if (s.type === 'blocks') {
      for (const item of s.items) { if (item.kind === 'products') await addRow(item); else addProduct(item.product); }
    } else if (s.type === 'collection_list') {
      for (const item of s.items) for (const id of (await addCollection(item.collection)).slice(0, 1)) wanted.add(id);
    } else if (s.type === 'product_grid') {
      for (const id of (await pageProductIds(tx, accountId, { sort: sortOf(s.settings) }, null, sectionLimit(s.settings.limit, 8, 24))).ids) wanted.add(id);
    } else if (s.type === 'featured_collection') {
      // With nothing chosen it asks for no products of its own, so shops that saved it that way look as they always did.
      if (s.settings.collection || s.settings.category) await addRow(s.settings);
    } else if (s.type === 'quick_order') await addRow(s.settings);
  }
  const products = wanted.size ? await loadProducts(tx, accountId, handle, { productIds: [...wanted], limit: wanted.size }) : [];
  const dated = visible.some((s) => [s.settings, ...s.items].some((part) => part.sort === 'newest'));
  return { products, collections, newest: dated ? await newestFirst(tx, accountId, products.map((p) => p.id)) : [] };
}

/** These products' ids, the latest added first (the order of the list pages' "newest"). */
export async function newestFirst(tx: TenantTransaction, accountId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM shop_products
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY created_at DESC, name, id`;
  return rows.map((r) => r.id);
}

/** The reviews that sections and blocks of reviews show, read once for each order and scope. A collection that is gone or not published has none. */
export async function loadSectionReviews(tx: TenantTransaction, accountId: string, sections: ShopSection[]): Promise<Record<string, ShopReviews>> {
  const out: Record<string, ShopReviews> = {};
  for (const values of reviewParts(sections)) {
    const key = reviewsKey(values), best = values.reviewOrder === 'best', { collection: collectionId, category } = values;
    if (out[key]) continue;
    if (collectionId) {
      const collection = isUuid(collectionId) ? await loadPublishedCollection(tx, accountId, { id: collectionId }) : null;
      out[key] = await loadShopReviews(tx, accountId, { best, productIds: collection ? await collectionProductIds(tx, accountId, collection.def) : [] });
    } else out[key] = await loadShopReviews(tx, accountId, { best, ...(isUuid(category) && { categoryId: category }) });
  }
  return out;
}

/** What a list of sections draws from: their products, categories, collections and best sellers. */
async function sectionsDataTx(tx: TenantTransaction, accountId: string, handle: string, sections: ShopContent['sections']): Promise<Omit<ShopHome, 'shop' | 'content'>> {
  const now = Date.now();
  // With those still to come: the data is kept for a while (shop-cache.ts), and the page itself shows them on time.
  // A hidden block is not drawn, so nothing is read for it.
  const visible = sections.filter((s) => !s.hidden && !(s.style?.until && Date.parse(s.style.until) <= now)).map((s) => (s.type === 'blocks' ? { ...s, items: shownBlocks(s.items) } : s));
  const { products, collections, newest } = await homeProductsTx(tx, accountId, handle, visible);
  const categories = visible.some((s) => s.type === 'categories') ? await loadCatalogueCategories(tx, accountId) : [];
  const byCategory = visible.some((s) => s.type === 'featured_collection' || (s.type === 'quick_order' && s.settings.category) || (s.type === 'blocks' && s.items.some((item) => item.kind === 'products' && item.category)));
  const tree = visible.some((s) => s.type === 'categories' && s.items.length) ? await loadNamedCategories(tx, accountId) : byCategory ? await loadCategoryTree(tx, accountId) : [];
  // Ranked over the days of the first section it is given: one that shows now, where there is one.
  const showing = [...visible.filter((s) => showsAt(s, now)), ...visible.filter((s) => !showsAt(s, now))];
  const bestSellers = await loadHomeBestSellers(tx, accountId, showing, (ids) => loadProducts(tx, accountId, handle, { productIds: ids, limit: ids.length }));
  const reviews = reviewParts(visible).length ? await loadSectionReviews(tx, accountId, visible) : undefined;
  const forms = await loadSectionForms(tx, accountId, visible);
  const posts = visible.some((s) => s.type === 'blog_posts') ? await loadSectionPosts(tx, accountId, visible) : undefined;
  return { products, categories, tree, collections, newest, bestSellers, ...(reviews && { reviews }), ...(Object.keys(forms).length && { forms }), ...(posts && { posts }) };
}

async function homeTx(tx: TenantTransaction, accountId: string, handle: string): Promise<ShopHome | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  return loaded && { ...loaded, ...(await sectionsDataTx(tx, accountId, handle, loaded.content.sections)) };
}

async function customPageTx(tx: TenantTransaction, accountId: string, handle: string, slug: string): Promise<(ShopHome & { page: ShopCustomPage }) | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  const page = loaded?.content.customPages?.find((p) => p.slug === slug && !p.hidden);
  return loaded && page ? { ...loaded, ...(await sectionsDataTx(tx, accountId, handle, page.sections)), page } : null;
}

/** A page the shop built itself, with what its sections need; null when there is none at `slug` or it is hidden. */
export async function loadShopCustomPage(handle: string, slug: string): Promise<(ShopHome & { page: ShopCustomPage }) | null> {
  return isCustomPageSlug(slug) ? withPublicShopData(handle, 'custom-page', customPageTx, slug) : null;
}

async function pageSectionsTx(tx: TenantTransaction, accountId: string, handle: string, page: DesignedPage, design: string | null): Promise<(ShopHome & { sections: ShopSection[] }) | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  const own = design ? loaded?.content.designs?.find((d) => d.id === design && d.page === page) : undefined;
  const sections = own ? own.sections : loaded?.content.pageSections?.[page];
  return loaded && sections?.length ? { ...loaded, ...(await sectionsDataTx(tx, accountId, handle, sections)), sections } : null;
}

/**
 * The sections the shop put over and under a product, the product lists or the cart, with their data; null when it has none.
 * `design`: the page design of this product or list (PageDesign), which has sections of its own. Once per request.
 */
export const loadShopPageSections = cache((handle: string, page: DesignedPage, design: string | null = null): Promise<(ShopHome & { sections: ShopSection[] }) | null> =>
  withPublicShopData(handle, 'page-sections', pageSectionsTx, page, design));

export function loadShopHome(handle: string): Promise<ShopHome | null> {
  return withPublicShopData(handle, 'home', homeTx);
}

/** What the generated policy pages say, from the store settings (no customer data). */
export interface ShopPolicyFacts {
  legalName: string | null;
  address: string | null;
  currency: string | null;
  returnWindowDays: number;
  cod: { enabled: boolean; feeMinor: number };
  shippingRates: Array<{ name: string; country: string | null; feeMinor: number; minSubtotalMinor: number }>;
}

export async function loadPolicyFacts(tx: TenantTransaction, accountId: string): Promise<ShopPolicyFacts> {
  const [settings] = await tx.$queryRaw<{ legal_name: string | null; address: string | null; currency: string; return_window_days: number }[]>`
    SELECT legal_name, address, currency, return_window_days
    FROM commerce_settings WHERE account_id=${accountId}::uuid`;
  const rates = await tx.$queryRaw<{ name: string; country: string | null; fee_minor: bigint; min_subtotal_minor: bigint }[]>`SELECT name, country, fee_minor, min_subtotal_minor
    FROM shipping_rates WHERE account_id=${accountId}::uuid AND active ORDER BY fee_minor, name LIMIT 20`;
  // As the checkout decides it: the switch alone promises nothing when no delivery price allows it.
  const cod = await loadShopCod(tx, accountId);
  return {
    legalName: settings?.legal_name ?? null, address: settings?.address ?? null, currency: settings?.currency ?? null,
    returnWindowDays: settings?.return_window_days ?? 7,
    cod: { enabled: cod.available, feeMinor: cod.feeMinor },
    shippingRates: rates.map((r) => ({ name: r.name, country: r.country, feeMinor: minorFromDb(r.fee_minor) ?? 0, minSubtotalMinor: minorFromDb(r.min_subtotal_minor) ?? 0 })),
  };
}

/** The automatic discounts that are switched on. Those for paying online only while the shop can take it: the checkout refuses it otherwise. */
export async function loadOfferRules(tx: TenantTransaction, accountId: string): Promise<OfferRule[]> {
  const rules = offerRules(await loadAutoDiscountsTx(tx, accountId));
  return rules.some((r) => r.kind === 'prepaid') && !(await onlinePaymentReady(tx, accountId)) ? rules.filter((r) => r.kind !== 'prepaid') : rules;
}

/** Whether the shop takes cash on delivery anywhere, as pricing.ts decides it for an address: a delivery price that allows it, or local delivery, which always does. */
export async function loadShopCod(tx: TenantTransaction, accountId: string): Promise<ShopCod> {
  const [row] = await tx.$queryRaw<{ available: boolean; cod_fee_minor: bigint }[]>`SELECT s.cod_fee_minor, s.cod_enabled AND (
      EXISTS (SELECT 1 FROM shipping_rates r WHERE r.account_id=s.account_id AND r.active AND r.cod_allowed)
      OR EXISTS (SELECT 1 FROM shop_delivery_options d WHERE d.account_id=s.account_id AND d.local_enabled)) AS available
    FROM commerce_settings s WHERE s.account_id=${accountId}::uuid`;
  return { available: !!row?.available, feeMinor: minorFromDb(row?.cod_fee_minor ?? null) ?? 0 };
}

async function pageTx(tx: TenantTransaction, accountId: string): Promise<{ shop: PublicShop; content: ShopContent; facts: ShopPolicyFacts } | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  if (!loaded) return null;
  return { ...loaded, facts: await loadPolicyFacts(tx, accountId) };
}

/** A store page (About, Contact, FAQ or a policy): the shop, its content and the policy facts. */
export function loadShopPage(handle: string): Promise<{ shop: PublicShop; content: ShopContent; facts: ShopPolicyFacts } | null> {
  return withPublicShopData(handle, 'page', pageTx);
}

export interface ShopProductPage {
  shop: PublicShop; product: PublicProduct; related: PublicProduct[]; reviews: ProductReviews;
  /** Often bought together (store plan Phase 3): same shape as any product, never counts or order ids. Falls back to `related`. */
  boughtTogether: PublicProduct[];
  /** True when too few shared sales exist and `boughtTogether` is just `related`. */
  togetherIsRelated: boolean;
  /** Store Batch 6: the seller's search listing (null = name / description / first image), the first SKU and the last change. */
  seo: { title: string | null; description: string | null; imageUrl: string | null; sku: string | null; updatedAt: string; brand?: string | null; gtin?: string | null };
  /** The product's video, drawn with its photos. */
  video?: ProductVideo;
  /** How many of `boughtTogether` the seller chose by hand: they are all shown. */
  picked?: number;
  /** The page design made for this product or its category, and how the page is put together (the design's, else the usual). */
  design: string | null;
  /** Backlog 304: the seller's own lines under the name and words on the buy button; left out while there are none or the switch is off. */
  texts?: ProductTexts;
  main?: ProductPage;
  /** Rules that can count for this product, also those still to come: runningOffers() when the page is drawn. Read while "offers" or "cod" is on the page. */
  offers?: ShopOffer[];
  /** Read while "cod" is on the page. */
  cod?: ShopCod;
}

export interface ProductTexts { highlights: string[]; buyButton: string | null }

/** Candidates fetched before unsellable ones are dropped; the page shows at most SUGGESTION_LIMIT. */
const SUGGESTION_CANDIDATES = 20;

/**
 * Up to eight other published, sellable products that most often share a real
 * sale (paid, confirmed cash on delivery, dispatched or fulfilled; the last
 * 365 days) with any of `seedIds`, ranked by shared orders then name. One SQL
 * ranking, then the ordinary public product load, so nothing but the public
 * product shape leaves.
 */
export async function loadBoughtTogether(tx: TenantTransaction, accountId: string, handle: string, seedIds: string[]): Promise<PublicProduct[]> {
  if (!seedIds.length) return [];
  const ranked = await tx.$queryRaw<{ id: string }[]>`
    SELECT v2.product_id::text AS id
    FROM orders o
    JOIN order_items i1 ON i1.account_id=o.account_id AND i1.order_id=o.id
    JOIN shop_variants v1 ON v1.account_id=i1.account_id AND v1.id=i1.variant_id
    JOIN order_items i2 ON i2.account_id=o.account_id AND i2.order_id=o.id
    JOIN shop_variants v2 ON v2.account_id=i2.account_id AND v2.id=i2.variant_id
    JOIN shop_products p ON p.account_id=v2.account_id AND p.id=v2.product_id AND shop_product_live(p.status, p.publish_at, p.hide_at)
    WHERE o.account_id=${accountId}::uuid AND o.created_at > now() - interval '365 days'
      AND (o.status IN ('paid','partially_shipped','dispatched','fulfilled') OR (o.status='confirmed' AND o.payment_method='cod'))
      AND v1.product_id = ANY(${seedIds}::uuid[]) AND v2.product_id <> ALL(${seedIds}::uuid[])
    GROUP BY v2.product_id, p.name
    ORDER BY count(DISTINCT o.id) DESC, p.name, v2.product_id
    LIMIT ${SUGGESTION_CANDIDATES}`;
  const ids = ranked.map((r) => r.id);
  if (!ids.length) return [];
  return pickSuggestions(ids, await loadProducts(tx, accountId, handle, { productIds: ids, limit: SUGGESTION_CANDIDATES }));
}

async function productTx(tx: TenantTransaction, accountId: string, handle: string, by: { id: string } | { slug: string }): Promise<ShopProductPage | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  const shop = loaded?.shop;
  const [product] = await loadProducts(tx, accountId, handle, { ...('id' in by ? { productId: by.id } : { productSlug: by.slug }), limit: 1 });
  if (!shop || !product) return null;
  const [meta] = await tx.$queryRaw<{ seo_title: string | null; seo_description: string | null; seo_image_id: string | null; sku: string | null; updated_at: Date; cod_available: boolean;
    brand: string | null; gtin: string | null; video_url: string | null; related_ids: string[] | null;
    highlights: string | null; buy_button_text: string | null }[]>`
    SELECT p.seo_title, p.seo_description, p.seo_image_id::text AS seo_image_id, p.updated_at, p.cod_available, p.brand, p.video_url, p.related_ids::text[] AS related_ids, p.highlights, p.buy_button_text,
      (SELECT v.barcode FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL AND v.price_minor IS NOT NULL
        AND v.barcode ~ '^([0-9]{8}|[0-9]{12,14})$' ORDER BY v.position, v.sku LIMIT 1) AS gtin,
      (SELECT v.sku FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL AND v.price_minor IS NOT NULL
        ORDER BY v.position, v.sku LIMIT 1) AS sku
    FROM shop_products p WHERE p.account_id=${accountId}::uuid AND p.id=${product.id}::uuid`;
  const seo: ShopProductPage['seo'] = {
    title: meta?.seo_title ?? null, description: meta?.seo_description ?? null,
    imageUrl: meta?.seo_image_id ? shopImageUrl(handle, meta.seo_image_id) : null, sku: meta?.sku ?? null,
    updatedAt: (meta?.updated_at ?? new Date()).toISOString(), brand: meta?.brand ?? null, gtin: meta?.gtin ?? null,
  };
  const video = productVideo(meta?.video_url);
  const texts = productCardsEnabled() && (meta?.highlights || meta?.buy_button_text) ? { highlights: meta.highlights?.split('\n') ?? [], buyButton: meta.buy_button_text } : null;
  // Chosen by hand (in the seller's order), ahead of the automatic ones; only those a buyer can open.
  const chosenIds = meta?.related_ids ?? [];
  const found = chosenIds.length ? await loadProducts(tx, accountId, handle, { productIds: chosenIds, limit: chosenIds.length }) : [];
  const chosen = chosenIds.flatMap((id) => found.filter((p) => p.id === id));
  const first = (auto: PublicProduct[]) => [...chosen, ...auto.filter((p) => !chosen.some((c) => c.id === p.id))].slice(0, Math.max(SUGGESTION_LIMIT, chosen.length));
  const shelf = product.categoryId
    ? (await loadProducts(tx, accountId, handle, { categoryId: product.categoryId, limit: SUGGESTION_LIMIT + 1 })).filter((p) => p.id !== product.id).slice(0, SUGGESTION_LIMIT)
    : [];
  const related = first(shelf);
  const together = await loadBoughtTogether(tx, accountId, handle, [product.id]);
  const { designs, productPage } = loaded.content;
  // Only a shop with designs for categories needs to know the one over the product's.
  const [above] = product.categoryId && designs?.some((d) => d.page === 'product' && d.categories.length)
    ? await tx.$queryRaw<{ parent: string | null }[]>`SELECT parent_id::text AS parent FROM shop_categories WHERE account_id=${accountId}::uuid AND id=${product.categoryId}::uuid` : [];
  const design = designFor(designs, 'product', { product: product.id, category: product.categoryId, parent: above?.parent });
  const main = design ? design.product : productPage;
  const codOn = partIsOn('cod', loaded.content.modules, main);
  const offers = codOn || partIsOn('offers', loaded.content.modules, main) ? offersFor(await loadOfferRules(tx, accountId), product) : undefined;
  const shopCod = codOn ? await loadShopCod(tx, accountId) : undefined;
  return { shop, product, related, boughtTogether: together.length >= 2 ? first(together) : related, togetherIsRelated: chosen.length > 0 || together.length < 2, reviews: await loadProductReviews(tx, accountId, product.id), seo,
    design: design?.id ?? null, ...(main && { main }), ...(offers && { offers }), ...(video && { video }), ...(texts && { texts }), ...(chosen.length > 0 && { picked: chosen.length }),
    // The same as at the checkout (pricing.ts), but for the address, which is not known yet.
    ...(shopCod && { cod: { available: shopCod.available && !!meta?.cod_available && !product.digital, feeMinor: shopCod.feeMinor } }) };
}

/**
 * A product page by its slug or by its old id link (store Batch 6: `key` is either; the page answers an id with a 308 to the slug).
 * Both lookups run inside the handle's own account, so another shop's slug or id is simply not found.
 */
export function loadShopProduct(handle: string, key: string): Promise<ShopProductPage | null> {
  const by = readShopKey(key);
  if (!by) return Promise.resolve(null);
  return withPublicShopData(handle, 'product', productTx, by);
}

/** Products per category page; the sorts a category page offers. */
export const CATEGORY_PAGE_SIZE = LIST_PAGE_SIZE;
export const CATEGORY_SORTS = ['featured', 'price_asc', 'price_desc', 'name', 'newest'] as const satisfies readonly ListSort[];
export type CategorySort = (typeof CATEGORY_SORTS)[number];

/** A category page's query string: sort, the filters (shop-list-filter.ts), the keyset cursor and how many pages are shown. */
export interface CategoryQuery extends ListPicksQuery { sort?: unknown; after?: unknown; more?: unknown }

export interface ShopCategoryPage {
  shop: PublicShop;
  /** Store Batch 6: `slug` for categoryPath(); `parentSlug` for the "up" link. */
  category: { id: string; slug: string | null; name: string; parentId: string | null; parentSlug: string | null; description?: string | null } & ListingHead;
  children: Array<{ id: string; slug: string | null; name: string }>;
  products: PublicProduct[];
  /** Option filters on offer: name -> values, from the category's products. */
  options: Record<string, string[]>;
  /** Every filter on offer, with how many products each choice has. */
  facets: ListFacets;
  sort: CategorySort;
  /** Matching products in all. */
  total: number;
  /** The cursor of the next page (?after=), or null on the last. */
  next: string | null;
  /** The page design made for this category, and how the list is put together (the design's, else the usual). */
  design: string | null;
  list?: ListPage;
}

const wholeNumber = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return null;
  return Number(value);
};

/** A cursor as the client sent it (decoded and checked by the list loader), or null. */
const cursorParam = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 500 ? value : null);

/** What an address asks of a list, read and checked; all of it is part of the cache key. */
interface ListArgs { sort: CategorySort; picks: ListPicks; after: string | null; shown: number }

const listArgs = (query: CategoryQuery): ListArgs => ({
  sort: (CATEGORY_SORTS as readonly unknown[]).includes(query.sort) ? query.sort as CategorySort : 'featured',
  picks: readPicks(query), after: cursorParam(query.after), shown: readPagesShown(query.more),
});

/** The chosen filters as the list loader takes them. */
export function picksFilter(picks: ListPicks, currency: string | null): Omit<ListFilter, 'sort'> {
  // The price filter is in whole currency units (₹500), the prices in minor units.
  const unit = 10 ** currencyExponent(currency ?? 'INR');
  const minor = (value: number | null) => (value === null ? null : value * unit);
  return {
    minMinor: minor(picks.min), maxMinor: minor(picks.max), options: optionGroups(picks.options), brands: picks.brands, types: picks.types,
    tags: picks.tags, inStock: picks.stock, onSale: picks.sale, minRating: picks.rating,
  };
}

/** The filter of a list page. What the shop does not offer is not asked for either: a buyer is never filtered by something they cannot see. */
function listFilter(q: ListArgs, shop: PublicShop, list: ListPage | undefined) {
  return {
    sort: listOff(list).includes('sort') ? 'featured' : q.sort, ...picksFilter(allowedPicks(q.picks, listOff(list)), shop.currency),
    ...(list?.soldOutLast && { soldOutLast: true }),
  } satisfies ListFilter;
}

/** The filters a list offers that come from its products (price is typed, not offered). */
const FACET_PARTS = ['option', 'stock', 'sale', 'brand', 'type', 'tag', 'rating'] as const satisfies readonly ListPart[];

/** What a list can be filtered by; nothing is read where the shop switched all of it off. */
export async function facetsFor(tx: TenantTransaction, accountId: string, scope: ListFilter, list: ListPage | undefined): Promise<ListFacets> {
  if (FACET_PARTS.every((part) => listOff(list).includes(part))) return { options: {}, brands: [], types: [], tags: [], counts: {} };
  return listFacets(tx, accountId, scope);
}

/** How the usual lists are put together and the owner's words that mean the same, without the rest of the shop (search reads nothing else of it). */
export async function loadListSetup(tx: TenantTransaction, accountId: string): Promise<{ list?: ListPage; words?: SearchWords }> {
  const row = await loadStorefrontRow(tx, accountId);
  if (!row) return {};
  const content = readShopContent(row.document);
  return { list: content.listPage, words: content.searchWords };
}

type CategoryArgs = ListArgs & { by: { id: string } | { slug: string } };

async function categoryTx(tx: TenantTransaction, accountId: string, handle: string, q: CategoryArgs): Promise<ShopCategoryPage | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  const shop = loaded?.shop;
  const byId = 'id' in q.by ? q.by.id : null, bySlug = 'slug' in q.by ? q.by.slug : null;
  const [category] = await tx.$queryRaw<{ id: string; slug: string | null; name: string; parent_id: string | null; parent_slug: string | null;
    description: string | null; image: string | null; seo_title: string | null; seo_description: string | null }[]>`
    SELECT c.id::text AS id, c.slug, c.name, c.parent_id::text AS parent_id, pc.slug AS parent_slug, c.description, c.image, c.seo_title, c.seo_description FROM shop_categories c
    LEFT JOIN shop_categories pc ON pc.account_id=c.account_id AND pc.id=c.parent_id
    WHERE c.account_id=${accountId}::uuid AND (${byId}::uuid IS NULL OR c.id=${byId}::uuid) AND (${bySlug}::text IS NULL OR c.slug=${bySlug}::text)
      AND c.archived_at IS NULL`;
  if (!shop || !category) return null;
  const children = await tx.$queryRaw<{ id: string; slug: string | null; name: string }[]>`
    SELECT id::text AS id, slug, name FROM shop_categories WHERE account_id=${accountId}::uuid AND parent_id=${category.id}::uuid
      AND archived_at IS NULL ORDER BY position, name LIMIT 50`;
  const design = designFor(loaded.content.designs, 'catalogue', { category: category.id, parent: category.parent_id });
  const list = design ? design.list : loaded.content.listPage;
  const filter = { ...listFilter(q, shop, list), categoryId: category.id, withChildren: true };
  const page = await loadProductPage(tx, accountId, filter, q.after, publicImage(handle), q.shown * CATEGORY_PAGE_SIZE);
  const facets = await facetsFor(tx, accountId, { sort: 'featured', categoryId: category.id, withChildren: true }, list);
  return {
    shop, category: { id: category.id, slug: category.slug, name: category.name, parentId: category.parent_id, parentSlug: category.parent_slug,
      description: category.description, image: themeImageUrl(handle, category.image), seoTitle: category.seo_title, seoDescription: category.seo_description }, children,
    products: page.products.map(toPublicProduct), options: listOff(list).includes('option') ? {} : facets.options, facets,
    sort: filter.sort, total: await countProducts(tx, accountId, filter), next: page.next,
    design: design?.id ?? null, ...(list && { list }),
  };
}

/**
 * A category page: its products (and its sub-categories' products), sorted and filtered by price (in major units) and by one
 * option, 24 per page, all in SQL with a keyset cursor (?after=).
 */
export function loadShopCategory(handle: string, key: string, query: CategoryQuery = {}): Promise<ShopCategoryPage | null> {
  // Store Batch 6: `key` is the slug or the old id link (the page answers an id with a 308); both only inside this account.
  const by = readShopKey(key);
  if (!by) return Promise.resolve(null);
  const q = listArgs(query);
  return withPublicShopData(handle, rareView(q.picks, q.after, q.shown) ? null : 'category', categoryTx, { by, ...q });
}

// ---------------------------------------------------------------------------
// Collections (store plan Phase 4)

/** A category's or collection's picture (an address ready to draw) and search listing. */
export interface ListingHead { image?: string | null; seoTitle?: string | null; seoDescription?: string | null }

interface PublishedCollection {
  id: string; slug: string; title: string; description: string | null;
  image: string | null; seoTitle: string | null; seoDescription: string | null;
  def: { id: string; kind: CollectionKind; rules: ReturnType<typeof readStoredRules>; match: CollectionMatch; sort: CollectionSort };
}

/** A published collection by id or slug, or null. */
async function loadPublishedCollection(tx: TenantTransaction, accountId: string, by: { id?: string; slug?: string }): Promise<PublishedCollection | null> {
  const [row] = await tx.$queryRaw<{ id: string; slug: string; title: string; description: string | null; kind: CollectionKind; rules: unknown;
    match: CollectionMatch; sort: CollectionSort; image: string | null; seo_title: string | null; seo_description: string | null }[]>`
    SELECT id::text AS id, slug, title, description, kind, rules, match, sort, image, seo_title, seo_description FROM shop_collections
    WHERE account_id=${accountId}::uuid AND published AND (${by.id ?? null}::uuid IS NULL OR id=${by.id ?? null}::uuid)
      AND (${by.slug ?? null}::text IS NULL OR slug=${by.slug ?? null}) AND (${by.id ?? null}::uuid IS NOT NULL OR ${by.slug ?? null}::text IS NOT NULL)`;
  if (!row) return null;
  return { id: row.id, slug: row.slug, title: row.title, description: row.description,
    image: row.image, seoTitle: row.seo_title, seoDescription: row.seo_description,
    def:{ id: row.id, kind: row.kind, rules: readStoredRules(row.rules), match: row.match, sort: row.sort } };
}

export interface ShopCollectionPage {
  shop: PublicShop;
  collection: { id: string; slug: string; title: string; description: string | null } & ListingHead;
  products: PublicProduct[];
  /** Every filter on offer, with how many products each choice has. */
  facets: ListFacets;
  sort: CollectionSort;
  page: number;
  pages: number;
  total: number;
  /** The page design made for this collection, and how the list is put together (the design's, else the usual). */
  design: string | null;
  list?: ListPage;
}

/** The deepest collection page an address may ask for. */
const COLLECTION_MAX_PAGE = 500;

async function collectionTx(tx: TenantTransaction, accountId: string, handle: string, slug: string, wantedSort: CollectionSort | null, wantedPage: number,
  wanted: ListPicks, shown: number):
  Promise<ShopCollectionPage | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  const shop = loaded?.shop;
  const found = await loadPublishedCollection(tx, accountId, { slug });
  if (!shop || !found) return null;
  const design = designFor(loaded.content.designs, 'catalogue', { collection: found.id });
  const list = design ? design.list : loaded.content.listPage;
  const sort = (listOff(list).includes('sort') ? null : wantedSort) ?? found.def.sort;
  // Paged in SQL: only this page's ids are read (an address past the end shows the last page).
  const picks = allowedPicks(wanted, listOff(list));
  const def = { ...found.def, sort };
  const read = (at: number) => (hasPicks(picks) || list?.soldOutLast || shown > 1
    ? offsetProductIds(tx, accountId, { ...picksFilter(picks, shop.currency), sort, collection: def, soldOutLast: list?.soldOutLast },
      (at - 1) * CATEGORY_PAGE_SIZE, shown * CATEGORY_PAGE_SIZE)
    : collectionProductPage(tx, accountId, def, (at - 1) * CATEGORY_PAGE_SIZE, CATEGORY_PAGE_SIZE));
  let page = wantedPage;
  let slice = await read(page);
  const pages = Math.max(1, Math.ceil(slice.total / CATEGORY_PAGE_SIZE));
  if (page > pages) {
    page = pages;
    slice = await read(page);
  }
  const products = await loadProductsInOrder(tx, accountId, slice.ids, publicImage(handle));
  return {
    shop, collection: { id: found.id, slug: found.slug, title: found.title, description: found.description,
      image: themeImageUrl(handle, found.image), seoTitle: found.seoTitle, seoDescription: found.seoDescription },
    products: products.map(toPublicProduct), sort, page, pages, total: slice.total,
    facets: await facetsFor(tx, accountId, { sort: 'featured', collection: def }, list),
    design: design?.id ?? null, ...(list && { list }),
  };
}

/** A collection page: its published, sellable products in the collection's order (or ?sort=), filtered, 24 per page, paged in SQL. */
export function loadShopCollection(handle: string, slug: string, query: ListPicksQuery & { sort?: unknown; page?: unknown; more?: unknown } = {}):
  Promise<ShopCollectionPage | null> {
  if (typeof slug !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 60) return Promise.resolve(null);
  const sort = COLLECTION_SORTS.includes(query.sort as CollectionSort) ? query.sort as CollectionSort : null;
  const page = Math.min(COLLECTION_MAX_PAGE, Math.max(1, wholeNumber(query.page) ?? 1));
  const picks = readPicks(query), shown = readPagesShown(query.more);
  return withPublicShopData(handle, page > 1 || rareView(picks, null, shown) ? null : 'collection', collectionTx, slug, sort, page, picks, shown);
}

export interface ShopAllPage {
  shop: PublicShop; products: PublicProduct[]; next: string | null; list?: ListPage;
  /** Only where the shop asked for sorting and filters on this page: the sort it is in, the filters on offer and how many match. */
  sort?: CategorySort; options?: Record<string, string[]>; facets?: ListFacets; total?: number;
}

async function allTx(tx: TenantTransaction, accountId: string, handle: string, q: ListArgs): Promise<ShopAllPage | null> {
  const loaded = await loadPublicShopWithContent(tx, accountId);
  if (!loaded) return null;
  const { shop, content: { listPage: list } } = loaded;
  const filter: ListFilter = list?.all ? listFilter(q, shop, list) : { sort: 'featured', ...(list?.soldOutLast && { soldOutLast: true }) };
  const page = await loadProductPage(tx, accountId, filter, q.after, publicImage(handle), q.shown * LIST_PAGE_SIZE);
  const facets = list?.all ? await facetsFor(tx, accountId, { sort: 'featured' }, list) : null;
  return {
    shop, products: page.products.map(toPublicProduct), next: page.next, ...(list && { list }),
    ...(facets && { sort: filter.sort as CategorySort, options: listOff(list).includes('option') ? {} : facets.options, facets, total: await countProducts(tx, accountId, filter) }),
  };
}

/** The "all products" page: the catalogue order, 24 a page with a keyset cursor (?after=); sorted and filtered like a category where the shop asked for it. */
export function loadShopAll(handle: string, query: CategoryQuery = {}): Promise<ShopAllPage | null> {
  const q = listArgs(query);
  return withPublicShopData(handle, rareView(q.picks, q.after, q.shown) ? null : 'all', allTx, q);
}

// ---------------------------------------------------------------------------
// The browser cart

export interface CartPreviewLine {
  variantId: string;
  productId: string;
  name: string;
  options: Record<string, string>;
  qty: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  /** Units that can be bought now (null: no limit). */
  available: number | null;
  /** Pre-order: ships by this date (YYYY-MM-DD). */
  shipsBy: string | null;
  /** A digital download. */
  digital: boolean;
  /** The variant's own picture, else the product's first. Only where the shop's handle is known. */
  image?: string | null;
}
export interface CartPreview {
  lines: CartPreviewLine[];
  /** "You may also like": up to four products bought with the cart's products, not already in it. */
  suggestions?: PublicProduct[];
  /** The cart page's anonymous estimate with the optional pincode and coupon (cart-estimate.ts); null when it cannot be priced. */
  estimate?: CartEstimate | null;
  /** Variants that are no longer on sale, dropped from the cart. */
  removed: string[];
  subtotalMinor: number;
  currency: string | null;
}

/** Validate raw browser lines into a normalised cart, or throw invalid_cart. */
export function parseCartLines(input: unknown): CartLine[] {
  if (!Array.isArray(input) || !input.length || input.length > CART_LIMITS.maxLines) throw new StoreError('invalid_cart');
  const raw = input.map((l) => ({
    variantId: l && typeof l === 'object' ? (l as Record<string, unknown>).variantId : null,
    qty: l && typeof l === 'object' ? (l as Record<string, unknown>).qty : null,
  }));
  if (raw.some((l) => !isUuid(l.variantId))) throw new StoreError('invalid_cart');
  const lines = normaliseCart(raw as CartLine[]);
  if (!lines || !lines.length) throw new StoreError('invalid_cart');
  return lines;
}

/** variant id -> image row id: the variant's own picture, else the first one of its product. */
async function cartImageIds(tx: TenantTransaction, accountId: string, variantIds: string[]): Promise<Map<string, string>> {
  if (!variantIds.length) return new Map();
  const rows = await tx.$queryRaw<{ id: string; image: string }[]>`
    SELECT v.id::text AS id, COALESCE(v.image_id, first.id)::text AS image FROM shop_variants v
    LEFT JOIN LATERAL (SELECT i.id FROM shop_product_images i WHERE i.account_id=v.account_id AND i.product_id=v.product_id ORDER BY i.position LIMIT 1) first ON true
    WHERE v.account_id=${accountId}::uuid AND v.id = ANY(${variantIds}::uuid[]) AND COALESCE(v.image_id, first.id) IS NOT NULL`;
  return new Map(rows.map((r) => [r.id, r.image]));
}

/** Current names and prices for the browser cart. Unsellable lines are reported, not priced. With `handle`, each line carries its picture. */
export async function previewCartTx(tx: TenantTransaction, accountId: string, lines: CartLine[], handle?: string): Promise<CartPreview> {
  const settings = await loadPricingSettings(tx, accountId);
  const variants = await loadVariants(tx, accountId, lines.map((l) => l.variantId));
  const out: CartPreviewLine[] = [];
  const removed: string[] = [];
  for (const line of lines) {
    const v = variants.get(line.variantId);
    if (!v || !v.sellable || v.priceMinor === null) {
      removed.push(line.variantId);
      continue;
    }
    out.push({
      variantId: v.id, productId: v.productId, name: v.productName, options: v.optionValues, qty: line.qty,
      unitPriceMinor: v.priceMinor, lineTotalMinor: v.priceMinor * line.qty, available: v.available,
      shipsBy: v.preorderShipDate ?? null, digital: v.digital === true,
    });
  }
  if (handle) {
    const images = await cartImageIds(tx, accountId, out.map((l) => l.variantId));
    for (const line of out) line.image = images.has(line.variantId) ? shopImageUrl(handle, images.get(line.variantId)!) : null;
  }
  return { lines: out, removed, subtotalMinor: out.reduce((s, l) => s + l.lineTotalMinor, 0), currency: settings?.currency ?? null };
}

/** Every line must be on sale now; the stored cart of a code or a challenge is always sellable when saved. */
export async function assertSellable(tx: TenantTransaction, accountId: string, lines: CartLine[]): Promise<void> {
  const preview = await previewCartTx(tx, accountId, lines);
  if (preview.removed.length) throw new StoreError('variant_unavailable', { variantId: preview.removed[0] });
}

const cartJson = (lines: CartLine[]) => JSON.stringify(lines.map((l) => ({ variant_id: l.variantId, qty: l.qty })));
const storedCart = (value: unknown): CartLine[] => (Array.isArray(value) ? value : []).flatMap((l) =>
  l && typeof l === 'object' && isUuid((l as { variant_id?: unknown }).variant_id) && Number.isInteger((l as { qty?: unknown }).qty)
    ? [{ variantId: (l as { variant_id: string }).variant_id, qty: (l as { qty: number }).qty }] : []);

/** Put a cart into a freshly issued session (version 1, nothing else set yet). */
export async function seedSessionCart(tx: TenantTransaction, accountId: string, sessionId: string, lines: CartLine[]): Promise<void> {
  const seeded = await tx.$executeRaw`UPDATE storefront_sessions SET cart=${cartJson(lines)}::jsonb
    WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid AND cart='[]'::jsonb AND order_id IS NULL`;
  // The session now has items for the first time: the one abandoned-cart reminder, when the store has a delay set.
  if (seeded === 1 && lines.length > 0) await queueAbandonedCartTx(tx, accountId, sessionId);
}

// ---------------------------------------------------------------------------
// Durable limits (hashed keys in auth_rate_limits)

export const PUBLIC_SHOP_LIMITS = {
  /** identity: client IP */
  otpStartIp: { action: 'shop_otp_start_ip', maximum: 10, windowSeconds: 3600 },
  /** identity: account + phone */
  otpStartPhone: { action: 'shop_otp_start_phone', maximum: 3, windowSeconds: 900 },
  /** identity: account + phone; codes by SMS and on WhatsApp together */
  otpStartPhoneDay: { action: 'shop_otp_start_phone_day', maximum: 10, windowSeconds: 86_400 },
  /** identity: client IP */
  otpVerifyIp: { action: 'shop_otp_verify_ip', maximum: 30, windowSeconds: 600 },
  /** identity: client IP */
  cartCodeIp: { action: 'shop_cart_code_ip', maximum: 20, windowSeconds: 3600 },
  /** identity: contact id; an unknown "ORDER <CODE>" from one sender */
  cartCodeMiss: { action: 'shop_cart_code_miss', maximum: 10, windowSeconds: 3600 },
  /** identity: client IP; "Notify me on WhatsApp" codes */
  stockAlertIp: { action: 'shop_stock_alert_ip', maximum: 20, windowSeconds: 3600 },
  /** identity: sha256 of the buyer's account cookie; changes and "check out as" from a signed-in buyer */
  customerMutate: { action: 'shop_customer_mutate', maximum: 60, windowSeconds: 600 },
  /** identity: sha256 of the buyer's account cookie; product views kept for browse reminders (v1.4-b) */
  browseView: { action: 'shop_browse_view', maximum: 60, windowSeconds: 600 },
} as const;

export function enforceShopLimit(kind: keyof typeof PUBLIC_SHOP_LIMITS, identity: string): Promise<void> {
  const { action, maximum, windowSeconds } = PUBLIC_SHOP_LIMITS[kind];
  return enforceAuthRateLimit(action, identity, maximum, windowSeconds);
}

/** The code limits of one number at this shop. */
const otpPhoneLimits = (accountId: string, phone: string) => [PUBLIC_SHOP_LIMITS.otpStartPhoneDay, PUBLIC_SHOP_LIMITS.otpStartPhone]
  .map(({ action, maximum, windowSeconds }): AuthRateLimit => [action, `${accountId}:${phone}`, maximum, windowSeconds]);

/** Counts a try towards them; a refused one counts towards none. The day's limit has its own code, as waiting a few minutes does not help there. */
async function limitOtpPhone(accountId: string, phone: string): Promise<void> {
  const refused = await takeAuthRateLimits(otpPhoneLimits(accountId, phone));
  if (refused) throw new AuthError('Too many attempts. Try again later.', 429, refused[0] === PUBLIC_SHOP_LIMITS.otpStartPhoneDay.action ? 'otp_day_limit' : 'rate_limited');
}

// ---------------------------------------------------------------------------
// One-time code, on WhatsApp or by SMS

export const OTP = { digits: 6, ttlMinutes: 10, maxAttempts: 5 } as const;

function otpKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'shop-otp', 32));
}

/** HMAC of a code bound to its challenge, so a stored hash says nothing about another challenge. */
export function otpHash(challengeId: string, code: string): string {
  return createHmac('sha256', otpKey()).update(`${challengeId}:${code}`).digest('hex');
}

export function newOtpCode(): string {
  return String(randomInt(0, 10 ** OTP.digits)).padStart(OTP.digits, '0');
}

/** E.164 with the leading +, or null. */
export function normaliseBuyerPhone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const digits = parseInternationalPhone(value);
  return digits && /^[1-9][0-9]{7,14}$/.test(digits) ? `+${digits}` : null;
}

interface WhatsAppSender { phoneNumberId: string; accessTokenEnc: string; template: MessageTemplate; language: string }
/** At least one of the two. Both: WhatsApp only when the SMS surely did not go. */
interface OtpSender { sms: { templateId: string; variable: string } | null; whatsapp: WhatsAppSender | null }

/**
 * How a code can go to this number, or a StoreError. Without an SMS code template: on WhatsApp. With one: by SMS to an Indian mobile number while
 * the workspace can send SMS, and on WhatsApp where the shop's WhatsApp code template can be used.
 */
async function loadOtpSender(tx: TenantTransaction, accountId: string, row: StorefrontRow, phone: string): Promise<OtpSender> {
  const templateId = smsCodeTemplate(row);
  if (!templateId) return { sms: null, whatsapp: await whatsAppSender(tx, accountId, row) };
  const variable = await readySmsCodeVariable(tx, accountId, templateId), whatsapp = await usableWhatsAppSender(tx, accountId, row);
  if (variable && contactIndianMobile(phone.slice(1))) return { sms: { templateId, variable }, whatsapp };
  if (whatsapp) return { sms: null, whatsapp };
  throw variable ? new StoreError('invalid', { field: 'phone' }) : new StoreError('otp_unavailable');
}

/** Null where whatsAppSender refuses. */
const usableWhatsAppSender = (tx: TenantTransaction, accountId: string, row: CodeRow): Promise<WhatsAppSender | null> =>
  whatsAppSender(tx, accountId, row).catch((error) => {
    if (error instanceof StoreError && error.code === 'otp_unavailable') return null;
    throw error;
  });

/** The approved authentication template on the shop's number, ready to send, or a StoreError. */
async function whatsAppSender(tx: TenantTransaction, accountId: string, row: CodeRow): Promise<WhatsAppSender> {
  if (!row.otp_template_id || !row.whatsapp_config_id) throw new StoreError('otp_unavailable');
  let config;
  try {
    config = await getNumberConfig(tx, accountId, row.whatsapp_config_id);
  } catch (error) {
    if (error instanceof NoNumberError) throw new StoreError('otp_unavailable');
    throw error;
  }
  if (isNumberDisconnected(config) || !config.phone_number_id || !config.access_token) throw new StoreError('otp_unavailable');
  const [template] = await tx.$queryRaw<MessageTemplate[]>`SELECT * FROM message_templates
    WHERE account_id=${accountId}::uuid AND id=${row.otp_template_id}::uuid`;
  const status = String(template?.status ?? '').toUpperCase();
  if (!template || status !== 'APPROVED' || template.template_kind !== 'authentication') throw new StoreError('otp_unavailable');
  try {
    assertTemplateOnNumber(template, config);
  } catch {
    throw new StoreError('otp_unavailable');
  }
  return { phoneNumberId: config.phone_number_id, accessTokenEnc: config.access_token, template, language: template.language ?? 'en_US' };
}

/** The shop is open for an order: a storefront row, checkout configured and on. */
export async function openShopRow(tx: TenantTransaction, accountId: string): Promise<StorefrontRow> {
  await assertStoreOpenTx(tx, accountId, 'shop');
  const row = await loadStorefrontRow(tx, accountId);
  if (!row) throw new StoreError('not_found');
  return row;
}

export interface OtpStarted { challengeId: string; expiresAt: string; bySms?: true }
export interface OtpStartInput { phone: unknown; cart: unknown; clientIp: string; /** The referral code the buyer's link carried (store plan Phase 8, batch 6); unknown codes are ignored. */ ref?: unknown }

/**
 * What a code is for. A challenge is stored with its purpose and each verify
 * reads only its own, so the cart's code never signs a buyer in and the
 * account page's code never opens checkout.
 */
export type OtpPurpose = 'checkout' | 'sign_in';

/**
 * Send a one-time code to the buyer's phone for this cart. Returns the
 * challenge id the page sends back with the code (bySms: it went by SMS). Refusals: invalid
 * (phone), invalid_cart, variant_unavailable, otp_unavailable, checkout_disabled,
 * store_not_configured, too_many or otp_day_limit (AuthError 429), send_failed, send_uncertain.
 */
export async function startOtp(handle: string, input: OtpStartInput): Promise<OtpStarted | null> {
  const phone = normaliseBuyerPhone(input.phone);
  if (!phone) throw new StoreError('invalid', { field: 'phone' });
  return sendOtp(handle, { phone, lines: parseCartLines(input.cart), purpose: 'checkout', clientIp: input.clientIp, ref: input.ref });
}

/**
 * The one send path for every code: the same sender, limits per IP and per
 * number, and outbound intent. A checkout code needs the shop open for orders
 * and a sellable cart; a sign-in code (no cart) needs only the shop itself.
 */
export async function sendOtp(handle: string, input: { phone: string; lines: CartLine[]; purpose: OtpPurpose; clientIp: string; ref?: unknown }):
  Promise<OtpStarted | null> {
  const { phone, lines, purpose } = input;
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  await enforceShopLimit('otpStartIp', input.clientIp);
  const code = newOtpCode();
  let prepared: { challengeId: string; expiresAt: Date; sender: OtpSender; smsId?: string };
  try {
    prepared = await inShopTenant(accountId, async (tx) => {
      const row = purpose === 'checkout' ? await openShopRow(tx, accountId) : await loadStorefrontRow(tx, accountId);
      if (!row) throw new StoreError('not_found');
      const sender = await loadOtpSender(tx, accountId, row, phone);
      if (purpose === 'checkout') await assertSellable(tx, accountId, lines);
      // Per number, after every other check, so a closed shop never spends the buyer's allowance.
      await limitOtpPhone(accountId, phone);
      const challengeId = randomUUID();
      const referralId = await lookupReferralCodeTx(tx, accountId, input.ref);
      const [inserted] = await tx.$queryRaw<{ expires_at: Date }[]>`
        INSERT INTO shop_otp_challenges(id,account_id,phone,code_hash,cart,purpose,expires_at,referral_code_id)
        VALUES(${challengeId}::uuid,${accountId}::uuid,${phone},${otpHash(challengeId, code)},${cartJson(lines)}::jsonb,${purpose},
          now() + make_interval(mins => ${OTP.ttlMinutes}),${referralId}::uuid)
        RETURNING expires_at`;
      // The SMS log's row, under the challenge's own send key: never the number, the code or the text.
      const [sms] = sender.sms ? await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO sms_messages(account_id,template_id,source,source_ref,intent_key)
        VALUES(${accountId}::uuid,${sender.sms.templateId}::uuid,'shop_code',${challengeId}::uuid,${otpIntentKey(challengeId)}) RETURNING id::text AS id` : [];
      return { challengeId, expiresAt: inserted.expires_at, sender, smsId: sms?.id };
    });
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
  const { sms, whatsapp } = prepared.sender;
  const started = { challengeId: prepared.challengeId, expiresAt: prepared.expiresAt.toISOString() };
  if (sms) {
    const refused = await sendOtpSms(accountId, prepared.smsId!, phone, { [sms.variable]: code });
    if (!refused) return { ...started, bySms: true };
    if (!whatsapp) {
      // The shop itself cannot send now, so nobody was asked to send: the try does not count for the number.
      if (refused === 'otp_unavailable') await giveBackAuthRateLimits(otpPhoneLimits(accountId, phone)).catch(() => undefined);
      throw new StoreError(refused);
    }
  }
  if (!whatsapp) throw new StoreError('otp_unavailable');
  try {
    // After a refused SMS under the same key: its send record says 'failed' (or there is none), and only then may it be claimed again.
    await dispatchOnce(accountId, otpIntentKey(prepared.challengeId), () => sendTemplateMessage({
      phoneNumberId: whatsapp.phoneNumberId, accessToken: decrypt(whatsapp.accessTokenEnc), to: phone.slice(1),
      templateName: whatsapp.template.name, language: whatsapp.language, template: whatsapp.template, messageParams: { authCode: code },
    }), { retryRejected: !!sms });
  } catch (error) {
    if (error instanceof UncertainDispatchError) throw new StoreError('send_uncertain');
    if (error instanceof MetaApiError) throw new StoreError('send_failed');
    throw error;
  }
  return started;
}

/** The dispatchOnce key of a code: one message for each challenge, whichever way it goes. */
const otpIntentKey = (challengeId: string) => `shop-otp:${challengeId}`;

/**
 * Sends the row's SMS through sendSms (its checks, its one call inside dispatchOnce, its log). One turn: nothing tries again by itself. Null: it went.
 * A code: it surely did not. An unclear outcome is thrown: the code may be on the phone, so it never goes another way too.
 */
async function sendOtpSms(accountId: string, messageId: string, phone: string, values: Record<string, string>): Promise<'otp_unavailable' | 'send_failed' | null> {
  let status;
  try {
    status = await sendSms({ accountId, messageId, to: phone.slice(1), values, customerValues: [] }, { attempts: 1, maxAttempts: 1 });
  } catch (error) {
    if (error instanceof UncertainDispatchError) throw new StoreError('send_uncertain');
    throw error;
  }
  // Skipped: the shop's codes are over their limit for the hour or the day, or SMS was turned off a moment ago.
  if (status === 'skipped') return 'otp_unavailable';
  return status === 'failed' || status === null ? 'send_failed' : null;
}

export interface OtpVerifyInput { challengeId: unknown; code: unknown; clientIp: string }

export interface ChallengeRow { id: string; phone: string; code_hash: string; cart: unknown; attempts: number; expires_at: Date;
  verified_at: Date | null; session_id: string | null }

/**
 * Check the code and open checkout: the buyer's contact is found or created
 * by phone, and a storefront session is issued with the cart. A replay of a
 * verified challenge answers the same link. Refusals: otp_invalid,
 * otp_expired, otp_locked, contact_blocked, too_many.
 */
/** The challenge id and code of a verify request, format-checked (otp_invalid otherwise). */
export function parseOtpVerify(input: { challengeId: unknown; code: unknown }): { challengeId: string; code: string } {
  if (!isUuid(input.challengeId) || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code.trim()))
    throw new StoreError('otp_invalid');
  return { challengeId: input.challengeId, code: input.code.trim() };
}

/**
 * Check a code against its challenge and count the attempt (committed even
 * when it is wrong). Only a challenge of the asked purpose is found: a code of
 * the other purpose is otp_invalid like an unknown one. `replay` is true when
 * the challenge was verified before with this same code.
 */
export async function checkOtp(accountId: string, challengeId: string, code: string, purpose: OtpPurpose):
  Promise<{ row: ChallengeRow; replay: boolean }> {
  const checked = await inShopTenant(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<ChallengeRow[]>`
      SELECT id::text AS id, phone, code_hash, cart, attempts, expires_at, verified_at, session_id::text AS session_id
      FROM shop_otp_challenges WHERE account_id=${accountId}::uuid AND id=${challengeId}::uuid AND purpose=${purpose} FOR UPDATE`;
    if (!row) return { ok: false as const, code: 'otp_invalid' as const };
    const expected = Buffer.from(row.code_hash, 'hex');
    const given = Buffer.from(otpHash(challengeId, code), 'hex');
    const match = expected.length === given.length && timingSafeEqual(expected, given);
    if (row.verified_at) return match ? { ok: true as const, row, replay: true } : { ok: false as const, code: 'otp_invalid' as const };
    if (row.attempts >= OTP.maxAttempts) return { ok: false as const, code: 'otp_locked' as const };
    if (row.expires_at.getTime() <= Date.now()) return { ok: false as const, code: 'otp_expired' as const };
    await tx.$executeRaw`UPDATE shop_otp_challenges SET attempts=attempts+1,
      verified_at=CASE WHEN ${match} THEN now() ELSE verified_at END WHERE account_id=${accountId}::uuid AND id=${challengeId}::uuid`;
    return match ? { ok: true as const, row, replay: false } : { ok: false as const, code: 'otp_invalid' as const };
  });
  if (!checked.ok) throw new StoreError(checked.code);
  return { row: checked.row, replay: checked.replay };
}

/** The buyer's contact for a verified phone (created like an API contact, inside the plan's contact limit). */
export async function buyerContactId(accountId: string, phone: string): Promise<string> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const auditUserId = await resolveAuditUserId(db, accountId);
  return (await findOrCreateContact(db, accountId, auditUserId, { phone }, { enforceLimit: true })).id;
}

export async function verifyOtp(handle: string, input: OtpVerifyInput): Promise<{ url: string } | null> {
  const { challengeId, code } = parseOtpVerify(input);
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  await enforceShopLimit('otpVerifyIp', input.clientIp);
  const sessionId = seededUuid(`storefront:public-otp:${accountId}:${challengeId}`);
  try {
    // 1. Check the code (a checkout challenge only).
    const checked = await checkOtp(accountId, challengeId, code, 'checkout');
    if (checked.row.session_id) return { url: await sessionUrl(accountId, handle, checked.row.session_id) };

    // 2. The buyer's contact.
    const contact = { id: await buyerContactId(accountId, checked.row.phone) };

    // 3. The session, replay-safe by challenge.
    const url = await inShopTenant(accountId, async (tx) => {
      const [blocked] = await tx.$queryRaw<{ blocked_at: Date | null }[]>`SELECT blocked_at FROM contacts
        WHERE account_id=${accountId}::uuid AND id=${contact.id}::uuid`;
      if (blocked?.blocked_at) throw new StoreError('contact_blocked');
      await assertStoreOpenTx(tx, accountId, 'shop');
      const issued = await issueSessionTx(tx, accountId, {
        sessionId, contactId: contact.id, conversationId: null, whatsappConfigId: (await loadStorefrontRow(tx, accountId))?.whatsapp_config_id ?? null,
        purpose: 'shop', source: 'shop', orderId: null, ttlHours: STOREFRONT_TTL.defaultHours, createdBy: null,
      });
      if (issued.created) await seedSessionCart(tx, accountId, sessionId, storedCart(checked.row.cart));
      await tx.$executeRaw`UPDATE shop_otp_challenges SET session_id=${sessionId}::uuid
        WHERE account_id=${accountId}::uuid AND id=${challengeId}::uuid`;
      return shopCheckoutUrl(handle, issued.token, await shopBaseUrlTx(tx, accountId, handle));
    });
    return { url };
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}

async function sessionUrl(accountId: string, handle: string, sessionId: string): Promise<string> {
  const { row, base } = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [found] = await tx.$queryRaw<{ token_epoch: number; revoked: boolean }[]>`
      SELECT token_epoch, revoked_at IS NOT NULL AS revoked FROM storefront_sessions WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid`;
    return { row: found, base: await shopBaseUrlTx(tx, accountId, handle) };
  }, getWorkerPrisma());
  if (!row || row.revoked) throw new StoreError('session_expired');
  return shopCheckoutUrl(handle, deriveStorefrontToken(sessionId, row.token_epoch), base);
}

/**
 * The themed checkout page's guard (/s/<handle>/checkout/<token>): true only when the token's live session belongs to
 * the workspace that owns this published handle. A token of another shop is false, so the page is the plain 404.
 * Both lookups are the fixed SECURITY DEFINER functions; only sha256(token) reaches the database.
 */
export async function checkoutTokenBelongsToShop(handle: string, token: string): Promise<boolean> {
  if (!isStorefrontTokenFormat(token)) return false;
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return false;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text FROM resolve_storefront_token(${storefrontTokenHash(token)})`;
  return hit?.account_id === accountId;
}

// ---------------------------------------------------------------------------
// "Order on WhatsApp"

export const CART_CODE = /^[A-HJ-NP-Z2-9]{6}$/;
const CART_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CART_CODE_TTL_HOURS = 48;

export function newCartCode(): string {
  return Array.from({ length: 6 }, () => CART_CODE_ALPHABET[randomInt(0, CART_CODE_ALPHABET.length)]).join('');
}

/** The code in an inbound "… ORDER <CODE>" text (the code ends the message), or null. */
export function parseShopOrderMessage(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const match = /(?:^|\s)ORDER ([A-HJ-NP-Z2-9]{6})$/.exec(text.trim().toUpperCase().replace(/[ \t]+/g, ' '));
  return match ? match[1] : null;
}

export interface CartCodeResult { code: string; whatsappUrl: string }

/** The message the buyer sends: the items for the shop's team to read, then the code on its own line. */
export function cartCodeMessage(shopName: string, lines: CartPreviewLine[], code: string): string {
  const t = getT('ShopPublic.whatsapp');
  const items = lines.slice(0, 20).map((l) => {
    const options = Object.values(l.options).join(', ');
    return `• ${l.qty} × ${l.name}${options ? ` (${options})` : ''}`;
  });
  const more = lines.length > 20 ? [t('more', { count: lines.length - 20 })] : [];
  return [t('intro', { shop: shopName }), ...items, ...more, '', `ORDER ${code}`].join('\n').slice(0, 1800);
}

/** Save the cart under a fresh code and answer the wa.me link that sends it. */
export async function createCartCode(handle: string, input: { cart: unknown; clientIp: string; ref?: unknown }): Promise<CartCodeResult | null> {
  const lines = parseCartLines(input.cart);
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  await enforceShopLimit('cartCodeIp', input.clientIp);
  try {
    return await inShopTenant(accountId, async (tx) => {
      const row = await openShopRow(tx, accountId);
      if (!row.whatsapp_phone || !row.whatsapp_config_id) throw new StoreError('whatsapp_order_unavailable');
      const preview = await previewCartTx(tx, accountId, lines);
      if (preview.removed.length) throw new StoreError('variant_unavailable', { variantId: preview.removed[0] });
      const shop = await loadPublicShopTx(tx, accountId);
      const referralId = await lookupReferralCodeTx(tx, accountId, input.ref);
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = newCartCode();
        const [saved] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO shop_cart_codes(account_id,code,cart,expires_at,referral_code_id)
          VALUES(${accountId}::uuid,${code},${cartJson(lines)}::jsonb,now() + make_interval(hours => ${CART_CODE_TTL_HOURS}),${referralId}::uuid)
          ON CONFLICT (account_id, code) DO NOTHING RETURNING id::text AS id`;
        if (saved) {
          const text = cartCodeMessage(shop?.name ?? handle, preview.lines, code);
          return { code, whatsappUrl: `https://wa.me/${row.whatsapp_phone}?text=${encodeURIComponent(text)}` };
        }
      }
      throw new StoreError('conflict');
    });
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}

export interface StockAlertResult { code: string; whatsappUrl: string }

/**
 * "Notify me on WhatsApp" for a sold-out variant: saves a code (48 hours) and answers the wa.me link whose
 * message ends with "NOTIFY <CODE>". Only a published product's live, priced, tracked variant that is out of
 * stock now gets one (variant_unavailable otherwise, in_stock when it can be bought); the shop needs its
 * WhatsApp number. Nothing is sent to anyone until the buyer's own message claims the code.
 */
export async function createStockAlert(handle: string, input: { variantId: unknown; clientIp: string }): Promise<StockAlertResult | null> {
  if (!isUuid(input.variantId)) throw new StoreError('invalid', { field: 'variantId' });
  const variantId = input.variantId;
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  await enforceShopLimit('stockAlertIp', input.clientIp);
  try {
    return await inShopTenant(accountId, async (tx) => {
      const row = await loadStorefrontRow(tx, accountId);
      if (!row) throw new StoreError('not_found');
      if (!row.whatsapp_phone || !row.whatsapp_config_id) throw new StoreError('whatsapp_order_unavailable');
      const [variant] = await tx.$queryRaw<{ name: string; option_values: Record<string, string> | null; in_stock: boolean }[]>`
        SELECT p.name, v.option_values, (COALESCE(shop_variant_availability(v.account_id, v.id), 1) > 0) AS in_stock
        FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
        WHERE v.account_id=${accountId}::uuid AND v.id=${variantId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)
          AND v.archived_at IS NULL AND v.price_minor IS NOT NULL AND v.track_inventory
          AND NOT v.preorder AND NOT p.is_bundle AND NOT p.is_digital`;
      if (!variant) throw new StoreError('variant_unavailable', { variantId });
      if (variant.in_stock) throw new StoreError('in_stock', { variantId });
      const options = Object.values(variant.option_values ?? {}).filter(Boolean).join(', ');
      const intro = getT('ShopPublic.stockAlert')('intro', { product: options ? `${variant.name} (${options})` : variant.name });
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = newCartCode();
        const [saved] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO shop_stock_alerts(account_id,code,variant_id,expires_at)
          VALUES(${accountId}::uuid,${code},${variantId}::uuid,now() + make_interval(hours => ${STOCK_ALERT_CODE_HOURS}))
          ON CONFLICT (account_id, code) DO NOTHING RETURNING id::text AS id`;
        if (saved) return { code, whatsappUrl: `https://wa.me/${row.whatsapp_phone}?text=${encodeURIComponent(stockAlertMessage(intro, code))}` };
      }
      throw new StoreError('conflict');
    });
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}

export interface ShopCartCodeInput {
  accountId: string;
  contactId: string;
  conversationId: string;
  /** whatsapp_config.id the message arrived on (null for legacy single-number payloads). */
  whatsappConfigId: string | null;
  code: string;
}

export interface ShopCartCodeResult {
  /** True when the code was ours: flows, automations, AI and the away message then stay silent. */
  handled: boolean;
  outcome: 'sent' | 'expired' | 'not_shop' | 'code_unknown' | 'rate_limited' | 'store_closed';
}

export async function codeLimitReached(contactId: string): Promise<boolean> {
  const { action, maximum } = PUBLIC_SHOP_LIMITS.cartCodeMiss;
  const key = hashToken(`${action}:${contactId.trim().toLowerCase()}`);
  // Reads the same auth_rate_limits row enforceAuthRateLimit writes, without counting (as booking codes do).
  const [row] = await getAuthPrisma().$queryRaw<{ attempts: number }[]>`
    SELECT attempts FROM auth_rate_limits WHERE key=${key} AND reset_at>NOW()`;
  return Boolean(row && row.attempts >= maximum);
}

export async function countMiss(contactId: string): Promise<void> {
  try {
    await enforceShopLimit('cartCodeMiss', contactId);
  } catch (error) {
    if (!(error instanceof AuthError && error.status === 429)) throw error;
  }
}

/**
 * An inbound "ORDER <CODE>" (called from processInboundActions; only the
 * reply runs inside its stage checkpoint). Claims the code for the sender, issues their storefront
 * session with the saved cart and replies with the checkout link in the
 * open window. The claim and the session are replay-safe (seeded by the
 * code); the reply is one outbound intent. Someone else's code, a code of
 * another number and an unknown code are ordinary text.
 */
export async function handleShopCartCode(input: ShopCartCodeInput,
  /** Wraps the one send (the inbound job passes its stage checkpoint); the claim before it is replay-safe on its own. */
  runSend: (send: () => Promise<ShopCartCodeResult>) => Promise<ShopCartCodeResult> = (send) => send()): Promise<ShopCartCodeResult> {
  const { accountId } = input;
  if (!CART_CODE.test(input.code) || !isUuid(input.contactId) || !isUuid(input.conversationId)) return { handled: false, outcome: 'code_unknown' };
  const worker = getWorkerPrisma();
  const context = { accountId, role: 'owner' as const };
  const scope = await withTenant(context, async (tx) => {
    const row = await loadStorefrontRow(tx, accountId);
    if (!row) return null;
    const [hit] = await tx.$queryRaw<{ id: string; cart: unknown; expires_at: Date; contact_id: string | null; session_id: string | null }[]>`
      SELECT id::text AS id, cart, expires_at, contact_id::text AS contact_id, session_id::text AS session_id FROM shop_cart_codes
      WHERE account_id=${accountId}::uuid AND code=${input.code}`;
    return { row, hit: hit ?? null, shopLink: await shopBaseUrlTx(tx, accountId, row.handle) };
  }, worker);
  if (!scope) return { handled: false, outcome: 'not_shop' };
  if (await codeLimitReached(input.contactId)) return { handled: false, outcome: 'rate_limited' };
  const hit = scope.hit;
  const otherNumber = input.whatsappConfigId && scope.row.whatsapp_config_id && input.whatsappConfigId !== scope.row.whatsapp_config_id;
  if (!hit || otherNumber || (hit.contact_id && hit.contact_id !== input.contactId)) {
    await countMiss(input.contactId);
    return { handled: false, outcome: 'code_unknown' };
  }
  const t = getT('ShopPublic.whatsapp');
  if (!hit.contact_id && hit.expires_at.getTime() <= Date.now()) {
    return runSend(() => replyOnce(() => sendStorefrontText({
      accountId, contactId: input.contactId, conversationId: input.conversationId, intentKey: `shop-cart:${hit.id}:expired:${input.contactId}`,
      text: linkMessageText(t('expired'), scope.shopLink), sender: { kind: 'bot', service: true },
    }), 'expired'));
  }

  const sessionId = seededUuid(`storefront:cart-code:${accountId}:${hit.id}`);
  let url: string;
  try {
    url = await inShopTenant(accountId, async (tx) => {
      await assertStoreOpenTx(tx, accountId, 'shop');
      const issued = await issueSessionTx(tx, accountId, {
        sessionId, contactId: input.contactId, conversationId: input.conversationId, whatsappConfigId: input.whatsappConfigId,
        purpose: 'shop', source: 'shop', orderId: null, ttlHours: STOREFRONT_TTL.defaultHours, createdBy: null,
      });
      if (issued.created) await seedSessionCart(tx, accountId, sessionId, storedCart(hit.cart));
      await tx.$executeRaw`UPDATE shop_cart_codes SET claimed_at=COALESCE(claimed_at, now()), contact_id=${input.contactId}::uuid,
        session_id=${sessionId}::uuid WHERE account_id=${accountId}::uuid AND id=${hit.id}::uuid
          AND (contact_id IS NULL OR contact_id=${input.contactId}::uuid)`;
      // An open shop: the link opens its own themed checkout. A password or coming-soon shop would show its lock screen to the
      // buyer's cookieless WhatsApp browser, so it gets the plain /shop/<token> link instead.
      const access = await loadShopAccessTx(tx, accountId);
      return access?.mode === 'open' ? shopCheckoutUrl(scope.row.handle, issued.token, scope.shopLink) : issued.url;
    }, 'inbound');
  } catch (error) {
    // The store closed (checkout off, plan, suspension) since the code was made: ordinary text.
    if (isShopHidden(error) || (error instanceof StoreError && ['checkout_disabled', 'store_not_configured', 'conflict'].includes(error.code)))
      return { handled: false, outcome: 'store_closed' };
    throw error;
  }
  return runSend(() => replyOnce(() => sendStorefrontText({
    accountId, contactId: input.contactId, conversationId: input.conversationId, intentKey: `shop-cart:${hit.id}:link`,
    text: linkMessageText(t('checkout'), url), sender: { kind: 'bot', service: true },
  }), 'sent'));
}

/**
 * One reply. A refusal decided before the send (StoreError) or a provider
 * rejection sent nothing and is not retried; UncertainDispatchError propagates
 * so the stage checkpoint records it for reconciliation.
 */
async function replyOnce(send: () => Promise<unknown>, outcome: 'sent' | 'expired'): Promise<ShopCartCodeResult> {
  try {
    await send();
  } catch (error) {
    if (error instanceof StoreError || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)) {
      console.warn('[public-shop] cart code reply not sent', error instanceof StoreError ? error.code : 'provider_rejected');
      return { handled: true, outcome };
    }
    throw error;
  }
  return { handled: true, outcome };
}

/** Just the shop (the layout's header and theme), for a visitor who may enter. */
export async function loadShopOnly(handle: string): Promise<PublicShop | null> {
  const gate = await loadShopGate(handle);
  return gate?.state === 'open' ? gate.shop : null;
}

// ---------------------------------------------------------------------------
// Shop access (store plan Phase 8, batch 3)

export type ShopGate =
  | { state: 'open'; shop: PublicShop; accountId: string }
  | { state: 'password' | 'coming_soon'; shop: PublicShop; accountId: string; message: string | null };

/** `version`: how often the shop's design went live, so a design the worker put there is not hidden by pages kept from before. */
type GateState = { accountId: string; version: number } & ({ open: true } | { open: false; mode: 'password' | 'coming_soon'; message: string | null });

/**
 * The gate, on every request (never cached): the handle resolves (resolve_public_shop), the plan feature and the suspension check
 * pass, and the visitor may enter (access mode; a password shop needs this visitor's cookie). Once per request (React cache), so
 * the layout and the page share one check. On a shop's own address every other shop is missing (v1.4-f). null when there is no such shop for the public.
 */
const gateState = cache(async (handle: string): Promise<GateState | null> => {
  if (!(await shopShownHere(handle))) return null;
  // A preview link opens the shop also before it is published, and while it is locked.
  const visit = await previewVisit(handle);
  if (visit) return { accountId: visit.accountId, version: 0, open: true };
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  try {
    return await inShopTenant(accountId, async (tx): Promise<GateState> => {
      const [{ version }] = await tx.$queryRaw<{ version: number }[]>`SELECT version FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
      if (await visitorMayEnterTx(tx, accountId)) return { accountId, version, open: true };
      const row = await loadShopAccessTx(tx, accountId);
      return { accountId, version, open: false, mode: row?.mode === 'password' ? 'password' : 'coming_soon', message: row?.message ?? null };
    }, 'none');
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
});

/**
 * What the shop layout shows: the shop itself, or its lock screen (a password form, or "coming soon" with the owner's message).
 * The gate runs on every request; the shop row it shows comes from the shop's data cache. null when there is no such shop.
 */
export async function loadShopGate(handle: string): Promise<ShopGate | null> {
  const gate = await gateState(handle);
  if (!gate) return null;
  const visit = await previewVisit(handle);
  const shop = visit ? await inPreview(visit, (tx) => loadPublicShopTx(tx, visit.accountId)) : await cachedShop(gate.accountId, handle, gate.version);
  if (!shop) return null;
  return gate.open ? { state: 'open', shop, accountId: gate.accountId } : { state: gate.mode, shop, accountId: gate.accountId, message: gate.message };
}
