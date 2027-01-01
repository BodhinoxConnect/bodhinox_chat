/**
 * The link-in-bio page of the public shop (store plan Phase 8, batch 6): /s/<handle>/links. The shop's logo and name, a short bio,
 * the admin's links in their order (plain http(s) URLs, at most 12) and up to six featured products, in the shop's theme. Admins
 * edit it (RLS and the route both check); agents read. It lives inside the shop layout, so a password or "coming soon" shop shows
 * its lock screen here too, and a page that is switched off is the plain 404.
 *
 * v2.4-e1, behind LINK_PAGE_V2_ENABLED: with the plan key link_page_plus (on for every plan) the page takes up to 100 links.
 * Without the key (or with the switch off) only the first 12 stored links are shown and edited; a save keeps any stored links
 * after the 12th, so turning the switch off never loses a seller's links. With the switch off every answer here is exactly what
 * it was before v2.4-e1.
 *
 * fix-h, behind the same switch: a workspace whose plan has link_page (every plan) can publish this page without a shop. The
 * save claims the address (a shop_storefronts row that stays unpublished; its UNIQUE handle settles a clash) and writes
 * shop_link_page.published. withStandaloneLinkPage decides when that page shows: only where no open or locked shop does, so a
 * live shop always owns its own page. A row saved before fix-h stays private until an admin saves it again.
 *
 * Backlog 307, no switch: the page's own title, description and picture for search engines and shared links (the rules of a
 * category or collection, listing-art.ts). Empty: the page looks there as it did before.
 *
 * Backlog 302, behind LINK_PAGE_GALLERY_ENABLED: an own gallery of library pictures and MP4 videos, in the admin's order. A file is public
 * only while the gallery of a page that is open right now names it (linkPageFile). Switch off: not shown, not saved, not served; what
 * was saved stays, and the library keeps its files (shop-files.ts, media-library.ts).
 *
 * Backlog 297, behind PAGE_DESIGN_ENABLED: a look for the buttons and a library video behind the page, public like a gallery file. Switch
 * off: not shown, not saved, not served; what was saved stays.
 */
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { checkListingImage, listingImageUrls, type ListingArt } from './catalogue/listing-art';
import { lockLibraryMedia, MEDIA_LIBRARY_BUCKET } from '@/lib/inbox/media-library';
import { mediaObjectUrl } from '@/lib/storage/client';
import { linkPageGalleryEnabled, linkPageV2Enabled } from './link-page-config';
import { postKey } from './link-page-keys';
import type { PublicLinkPageExtras } from './link-page-grid';
import { shopBaseUrlTx } from './shop-base-url';
import { galleryKind, isLinkButtonLook, type LinkButtonLook } from './link-page-limits';
import { pageDesignEnabled } from './page-design-config';
import { LINK_PAGE_LIMITS, listingRefusal, readStoredGallery, readStoredLinks, type GalleryItem, type LinkPageInput, type PageLink } from './link-page-rules';
import { isShopHandleFormat, isShopHidden, loadPublicShopTx, withPublicShop, type PublicProduct, type PublicShop } from './public-shop';
import { isUniqueViolation } from './returns';
import { shopImageUrl, themeImageUrl } from './shop-images';
import { shopShownHere } from './shop-page-host';
import { loadProductsWith } from './shop-products';
import { suggestHandle } from './shop-templates';
import { auditStoreChange, StoreError } from './store-settings';

export interface LinkPageView extends ListingArt {
  enabled: boolean;
  bio: string | null;
  links: PageLink[];
  featured_product_ids: string[];
  /** The public address, once the shop is published. */
  url: string | null;
  /** Backlog 307: where the dashboard shows the own picture from. */
  image_url: string | null;
  /** v2.4-e1, only while LINK_PAGE_V2_ENABLED is on: the most links this workspace may save (12, or 100 with link_page_plus). */
  max_links?: number;
  /** fix-h, the five below only while the switch is on. The workspace's address, null until one is claimed. */
  handle?: string | null;
  /** An address to offer from the business name, only while there is none. */
  handle_suggestion?: string | null;
  /** The shop itself is open to the public: published, on a plan with the online store. */
  shop_published?: boolean;
  /** The shop is set to password or coming soon, so this page is closed too, with or without a published shop. */
  shop_locked?: boolean;
  /** The plan includes the page without a shop (link_page). */
  standalone_allowed?: boolean;
  /** Backlog 302, only while LINK_PAGE_GALLERY_ENABLED is on. `url` is for the dashboard. */
  gallery?: LinkPageGalleryItem[];
  /** Backlog 297, only while PAGE_DESIGN_ENABLED is on. */
  design?: { buttons: LinkButtonLook | null; video: { id: string; filename: string; bytes: number } | null; /** The video also plays on phones. */ phones: boolean };
}

export interface LinkPageGalleryItem extends GalleryItem { kind: 'image' | 'video'; filename: string; url: string }

interface Row extends ListingArt { button_look: string | null; background_video: string | null; background_video_phones: boolean; gallery: unknown; enabled: boolean; bio: string | null; links: unknown; featured_product_ids: unknown; published: boolean }

/** Whether this workspace has the link page's extras (v2.4-e1): the switch and the plan key. */
export async function linkPagePlusTx(tx: TenantTransaction, accountId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!linkPageV2Enabled(env)) return false;
  return (await getEntitlements(tx, accountId)).features.link_page_plus === true;
}

const maxLinksFor = (plus: boolean) => (plus ? LINK_PAGE_LIMITS.linksPlus : LINK_PAGE_LIMITS.links);

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, LINK_PAGE_LIMITS.featured) : []);

const listingOf = (row: Row | null): ListingArt => ({ image: row?.image ?? null, seo_title: row?.seo_title ?? null, seo_description: row?.seo_description ?? null });

const readRowTx = async (tx: TenantTransaction, accountId: string): Promise<Row | null> =>
  (await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids, published, image, seo_title, seo_description, gallery, button_look, background_video, background_video_phones FROM shop_link_page WHERE account_id=${accountId}::uuid`)[0] ?? null;

/** Backlog 302: these gallery items whose file still exists in this workspace and may be shown, in their order. The save, the page and the media route all ask here. */
async function galleryFilesTx(tx: TenantTransaction, accountId: string, items: GalleryItem[]): Promise<LinkPageGalleryItem[]> {
  if (!items.length) return [];
  const rows = await tx.$queryRaw<{ id: string; object_key: string; content_type: string; original_name: string | null }[]>`SELECT id::text AS id, object_key, content_type, original_name
    FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND id = ANY(${items.map((i) => i.id)}::uuid[]) AND deleted_at IS NULL`;
  return items.flatMap((item) => {
    const row = rows.find((r) => r.id === item.id), kind = galleryKind(row?.content_type ?? null);
    return row && kind ? [{ ...item, kind, filename: row.original_name || row.object_key.split('/').pop()!, url: mediaObjectUrl(MEDIA_LIBRARY_BUCKET, row.object_key) }] : [];
  });
}

const lookOf = (row: Row | null): LinkButtonLook | null => (isLinkButtonLook(row?.button_look) ? row.button_look : null);
/** Backlog 297: the video behind the page, while its file still exists in this workspace and is one. */
async function backVideoTx(tx: TenantTransaction, accountId: string, ref: string | null | undefined): Promise<LinkPageGalleryItem | null> {
  const [file] = ref ? await galleryFilesTx(tx, accountId, [{ id: ref.slice('media:'.length), alt: null }]) : [];
  return file?.kind === 'video' ? file : null;
}
/** What a visit can use of a buyer's mobile data, for the owner's choice about phones. */
const bytesOfTx = async (tx: TenantTransaction, accountId: string, id: string): Promise<number> =>
  Number((await tx.$queryRaw<{ byte_size: bigint }[]>`SELECT byte_size FROM media_objects WHERE account_id=${accountId}::uuid AND id=${id}::uuid`)[0]?.byte_size ?? 0);

export function getLinkPage(ctx: TenantContext): Promise<LinkPageView> {
  return withTenant(ctx, async (tx) => {
    const row = await readRowTx(tx, ctx.accountId);
    const video = pageDesignEnabled() ? await backVideoTx(tx, ctx.accountId, row?.background_video) : null;
    const [shop] = await tx.$queryRaw<{ handle: string; published: boolean; access_mode: string }[]>`SELECT handle, published, access_mode FROM shop_storefronts WHERE account_id=${ctx.accountId}::uuid`;
    const plus = await linkPagePlusTx(tx, ctx.accountId);
    const listing = listingOf(row);
    const view: LinkPageView = {
      enabled: row?.enabled ?? false, bio: row?.bio ?? null, links: readStoredLinks(row?.links, maxLinksFor(plus)), featured_product_ids: ids(row?.featured_product_ids),
      url: shop?.published ? `${await shopBaseUrlTx(tx, ctx.accountId, shop.handle)}/links` : null,
      ...listing, image_url: listing.image && ((await listingImageUrls(tx, ctx.accountId, [listing.image])).get(listing.image) ?? null),
      ...(linkPageGalleryEnabled() ? { gallery: await galleryFilesTx(tx, ctx.accountId, readStoredGallery(row?.gallery)) } : {}),
      ...(pageDesignEnabled() ? { design: { buttons: lookOf(row), video: video && { id: video.id, filename: video.filename, bytes: await bytesOfTx(tx, ctx.accountId, video.id) }, phones: !!video && row?.background_video_phones === true } } : {}),
    };
    if (!linkPageV2Enabled()) return view;
    const { features } = await getEntitlements(tx, ctx.accountId);
    const shopOpen = shop?.published === true && features.storefront === true;
    const alone = !shopOpen && shop?.access_mode === 'open' && row?.enabled === true && row.published && features.link_page === true;
    const [account] = shop ? [] : await tx.$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${ctx.accountId}::uuid`;
    return {
      ...view, max_links: maxLinksFor(plus),
      // Only an address that opens: a published shop on a plan without the online store shows this page only by itself.
      url: shop && (shopOpen || alone) ? view.url ?? `${await shopBaseUrlTx(tx, ctx.accountId, shop.handle)}/links` : null,
      handle: shop?.handle ?? null, handle_suggestion: shop ? null : suggestHandle(account?.name ?? ''),
      shop_published: shopOpen, shop_locked: !!shop && shop.access_mode !== 'open', standalone_allowed: features.link_page === true,
    };
  });
}

/**
 * fix-h: the workspace's address, claimed when it has none (an unpublished shop_storefronts row) and this save turns the page on
 * under a plan with link_page. A draft, or a plan that cannot show the page, claims nothing: addresses are unique across all
 * workspaces and are never given back. Never a rename: an address the workspace already has is changed in the Online store
 * settings. True when it was claimed now. A clash with another workspace is a unique violation on the handle (handle_taken in
 * saveLinkPage).
 */
async function claimHandleTx(tx: TenantTransaction, accountId: string, input: LinkPageInput): Promise<boolean> {
  const [site] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid FOR UPDATE`;
  if (site) {
    if (input.handle && input.handle !== site.handle) throw new StoreError('invalid', { field: 'handle' });
    return false;
  }
  if (!input.enabled || (await getEntitlements(tx, accountId)).features.link_page !== true) return false;
  if (!input.handle) throw new StoreError('invalid_handle', { field: 'handle' });
  const claimed = await tx.$executeRaw`INSERT INTO shop_storefronts(account_id,handle,published) VALUES(${accountId}::uuid,${input.handle},false)
    ON CONFLICT (account_id) DO NOTHING`;
  // Another save of this workspace claimed an address meanwhile.
  if (claimed === 0) throw new StoreError('conflict');
  return true;
}

export async function saveLinkPage(ctx: TenantContext & { userId: string }, input: LinkPageInput): Promise<LinkPageView> {
  const v2 = linkPageV2Enabled();
  await withTenant(ctx, async (tx) => {
    const plus = await linkPagePlusTx(tx, ctx.accountId);
    if (input.links.length > LINK_PAGE_LIMITS.links) {
      // Only reachable while the switch is on (the route's parser caps at 12 otherwise).
      if (!linkPageV2Enabled()) throw new StoreError('invalid', { field: 'links' });
      assertFeature(await getEntitlements(tx, ctx.accountId), 'link_page_plus');
    }
    if (input.featuredProductIds.length) {
      const found = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM shop_products
        WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${input.featuredProductIds}::uuid[])`;
      if (found.length !== input.featuredProductIds.length) throw new StoreError('invalid', { field: 'featured_product_ids' });
    }
    let links: unknown[] = input.links;
    if (!plus) {
      // The admin saw and edited only the first 12 stored links: keep the ones after them (saved while the switch was on, or
      // under a plan with link_page_plus) so a switch rollback or a plan change never deletes them. Locked against a parallel save.
      const [stored] = await tx.$queryRaw<{ links: unknown }[]>`SELECT links FROM shop_link_page WHERE account_id=${ctx.accountId}::uuid FOR UPDATE`;
      if (Array.isArray(stored?.links) && stored.links.length > LINK_PAGE_LIMITS.links) {
        links = [...input.links, ...stored.links.slice(LINK_PAGE_LIMITS.links)].slice(0, LINK_PAGE_LIMITS.linksPlus);
        if (Buffer.byteLength(JSON.stringify(links)) > LINK_PAGE_LIMITS.linksBytes) throw new StoreError('invalid', { field: 'links' });
      }
    }
    const claimed = v2 && await claimHandleTx(tx, ctx.accountId, input);
    // fix-h: with the switch on a save also decides whether the page is public by itself; with it off a save can
    // only take that back (page turned off), so a page never becomes public by itself when the switch returns.
    if (v2) await tx.$executeRaw`INSERT INTO shop_link_page(account_id,enabled,bio,links,featured_product_ids,published)
      VALUES(${ctx.accountId}::uuid,${input.enabled},${input.bio},${JSON.stringify(links)}::jsonb,${JSON.stringify(input.featuredProductIds)}::jsonb,${input.enabled})
      ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, bio=EXCLUDED.bio, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids,
        published=EXCLUDED.published`;
    else await tx.$executeRaw`INSERT INTO shop_link_page(account_id,enabled,bio,links,featured_product_ids)
      VALUES(${ctx.accountId}::uuid,${input.enabled},${input.bio},${JSON.stringify(links)}::jsonb,${JSON.stringify(input.featuredProductIds)}::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, bio=EXCLUDED.bio, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids,
        published=shop_link_page.published AND EXCLUDED.enabled`;
    let own: ListingArt | null = null;
    if (input.listing) {
      // Read after the write above, which holds the row: a parallel save's fields are not lost.
      const stored = listingOf(await readRowTx(tx, ctx.accountId));
      own = { ...stored, ...input.listing };
      // An unchanged picture is not checked again: a library file removed since must not block other edits.
      if (own.image !== stored.image) await checkListingImage(tx, ctx.accountId, own.image);
      await tx.$executeRaw`UPDATE shop_link_page SET image=${own.image}, seo_title=${own.seo_title}, seo_description=${own.seo_description} WHERE account_id=${ctx.accountId}::uuid`;
    }
    if (input.gallery) {
      // Also after the write above. Only newly added files are checked: one taken out of the library since is still in the page's use.
      const stored = new Set(readStoredGallery((await readRowTx(tx, ctx.accountId))?.gallery).map((i) => i.id));
      const added = input.gallery.filter((i) => !stored.has(i.id));
      const live = new Set((await lockLibraryMedia(tx, ctx.accountId, added.map((i) => i.id), ctx)).map((m) => m.id));
      const files = await galleryFilesTx(tx, ctx.accountId, input.gallery);
      const bad = added.find((i) => !live.has(i.id) || !files.some((f) => f.id === i.id));
      if (bad) throw new StoreError('invalid', { field: `gallery.${input.gallery.indexOf(bad)}.id` });
      if (files.filter((f) => f.kind === 'video').length > LINK_PAGE_LIMITS.galleryVideos) throw new StoreError('invalid', { field: 'gallery' });
      await tx.$executeRaw`UPDATE shop_link_page SET gallery=${JSON.stringify(input.gallery)}::jsonb WHERE account_id=${ctx.accountId}::uuid`;
    }
    if (input.design) {
      // Also after the write above, and an unchanged video is not checked again.
      const { buttons, video, phones } = input.design, ref = video && `media:${video}`;
      if (video && ref !== (await readRowTx(tx, ctx.accountId))?.background_video
        && !((await lockLibraryMedia(tx, ctx.accountId, [video], ctx)).length && await backVideoTx(tx, ctx.accountId, ref))) throw new StoreError('invalid', { field: 'design.video' });
      await tx.$executeRaw`UPDATE shop_link_page SET button_look=${buttons}, background_video=${ref}, background_video_phones=${phones} WHERE account_id=${ctx.accountId}::uuid`;
    }
    // Counts only: the labels and addresses are the seller's own words and stay out of the audit trail.
    await auditStoreChange(tx, ctx, 'commerce.link_page_saved', ctx.accountId, { enabled: input.enabled, links: input.links.length, featured: input.featuredProductIds.length,
      ...(input.gallery ? { gallery: input.gallery.length } : {}),
      ...(input.design ? { button_look: input.design.buttons, background_video: input.design.video !== null, background_video_phones: input.design.phones } : {}),
      ...(v2 ? { handle_claimed: claimed } : {}),
      ...(own ? { own_title: own.seo_title !== null, own_description: own.seo_description !== null, own_picture: own.image !== null } : {}) });
  }).catch((error: unknown) => {
    // The only unique key this save can hit is the address.
    if (v2 && isUniqueViolation(error)) throw new StoreError('handle_taken', { field: 'handle' });
    throw listingRefusal(error);
  });
  return getLinkPage(ctx);
}

export interface PublicLinkPage { /** Backlog 307: what the seller chose for search and shared links; for the page's metadata only. */ listing: ListingArt; shop: PublicShop; bio: string | null; links: PageLink[]; products: PublicProduct[]; extras?: PublicLinkPageExtras;
  /** fix-h: shown without a shop, so there is no shop button, product or product link. */
  standalone?: true;
  /** Backlog 302, only while its switch is on. */
  gallery?: PublicGalleryItem[];
  /** Backlog 297, only while its switch is on and something is chosen: the button look, the address of the video, and whether phones play it too. */
  design?: { buttons: LinkButtonLook | null; video: string | null; phones: boolean } }

export interface PublicGalleryItem { id: string; kind: 'image' | 'video'; alt: string | null; url: string }

/** Backlog 302: nothing at all while the switch is off. */
async function publicGalleryTx(tx: TenantTransaction, accountId: string, handle: string, row: Row): Promise<{ gallery?: PublicGalleryItem[] }> {
  if (!linkPageGalleryEnabled()) return {};
  const files = await galleryFilesTx(tx, accountId, readStoredGallery(row.gallery));
  return { gallery: files.map(({ id, kind, alt }) => ({ id, kind, alt, url: themeImageUrl(handle, `media:${id}`)! })) };
}

/** Backlog 297: nothing at all while the switch is off. */
async function publicDesignTx(tx: TenantTransaction, accountId: string, handle: string, row: Row): Promise<Pick<PublicLinkPage, 'design'>> {
  if (!pageDesignEnabled()) return {};
  const buttons = lookOf(row), video = await backVideoTx(tx, accountId, row.background_video);
  return buttons || video ? { design: { buttons, video: video && themeImageUrl(handle, `media:${video.id}`), phones: !!video && row.background_video_phones } } : {};
}

type LoadExtras = (tx: TenantTransaction, accountId: string) => Promise<PublicLinkPageExtras>;

/**
 * What a visitor sees; null when the shop is not open to them or the page is off. v2.4-e2: `extras` (the page passes
 * loadPublicExtrasTx only while LINK_PAGE_V2_ENABLED is on) adds the grid and the web form block in the same transaction.
 */
export function loadPublicLinkPage(handle: string, extras?: LoadExtras): Promise<PublicLinkPage | null> {
  return withPublicShop(handle, async (tx, accountId) => {
    const row = await readRowTx(tx, accountId);
    if (!row?.enabled) return null;
    const plus = await linkPagePlusTx(tx, accountId);
    const shop = await loadPublicShopTx(tx, accountId);
    if (!shop) return null;
    const wanted = ids(row.featured_product_ids);
    const found = wanted.length ? await loadProductsWith(tx, accountId, { productIds: wanted, limit: LINK_PAGE_LIMITS.featured }, (image) => shopImageUrl(handle, image.id)) : [];
    // The admin's order; a product that is no longer on sale is left out.
    const products = wanted.flatMap((id) => found.filter((p) => p.id === id));
    const page: PublicLinkPage = { listing: listingOf(row), shop, bio: row.bio, links: readStoredLinks(row.links, maxLinksFor(plus)), products, ...(await publicGalleryTx(tx, accountId, handle, row)), ...(await publicDesignTx(tx, accountId, handle, row)) };
    return extras ? { ...page, extras: await extras(tx, accountId) } : page;
  }).then((page) => page ?? null);
}

/**
 * fix-h: tenant work for a visitor of a link page shown without a shop; null when it is not public that way. All of these hold:
 * the switch is on, this address may show the handle, the page is on and published, the plan has link_page, the workspace is
 * not suspended, there is no published shop on a plan with the online store (that shop, or its lock screen, owns the page), and
 * the shop is not set to password or coming soon: unpublishing it, or losing the plan, must not open what its lock hid. An
 * address claimed for this page alone has the default, open.
 */
export async function withStandaloneLinkPage<T>(handle: string, work: (tx: TenantTransaction, accountId: string, row: Row) => Promise<T>): Promise<T | null> {
  if (!linkPageV2Enabled() || !isShopHandleFormat(handle) || !(await shopShownHere(handle))) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM resolve_public_link_page(${handle})`;
  if (!hit) return null;
  const accountId = hit.account_id;
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const { features } = await getEntitlements(tx, accountId);
      if (features.link_page !== true) return null;
      await requireSendingAllowed(tx, accountId);
      const row = await readRowTx(tx, accountId);
      if (!row?.enabled || !row.published) return null;
      const [shop] = await tx.$queryRaw<{ published: boolean; access_mode: string }[]>`SELECT published, access_mode FROM shop_storefronts WHERE account_id=${accountId}::uuid AND handle=${handle}`;
      if (!shop || shop.access_mode !== 'open' || (shop.published && features.storefront === true)) return null;
      return work(tx, accountId, row);
    }, getWorkerPrisma());
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}

/** fix-h: what a visitor sees on a link page without a shop: no products, and a grid tile of a product opens its post. */
export function loadStandaloneLinkPage(handle: string, extras?: LoadExtras): Promise<PublicLinkPage | null> {
  return withStandaloneLinkPage(handle, async (tx, accountId, row): Promise<PublicLinkPage | null> => {
    const shop = await loadPublicShopTx(tx, accountId);
    if (!shop) return null;
    const page: PublicLinkPage = {
      listing: listingOf(row),
      // An uploaded logo is served by the shop's media route, which answers only for a published shop.
      shop: { ...shop, logoUrl: shop.logoUrl?.startsWith('https://') ? shop.logoUrl : null },
      bio: row.bio, links: readStoredLinks(row.links, maxLinksFor(await linkPagePlusTx(tx, accountId))), products: [], standalone: true,
      ...(await publicGalleryTx(tx, accountId, handle, row)),
      ...(await publicDesignTx(tx, accountId, handle, row)),
    };
    if (!extras) return page;
    const { grid, formKey } = await extras(tx, accountId);
    return { ...page, extras: { grid: grid.map((t) => (t.external ? t : { ...t, key: postKey(t.mediaId), external: true })), formKey } };
  });
}

/**
 * Backlog 307, 302 and 297: the workspace whose link page shows this library file, as its own picture, in its gallery or behind the page, for the public media
 * route; null unless the page itself is open to this visitor right now, as part of the shop or alone. Never through a preview link or a
 * lock screen. Only the gallery and the background hold videos.
 */
export async function linkPageFile(handle: string, mediaId: string): Promise<{ account: string; video: boolean } | null> {
  const id = mediaId.toLowerCase();
  const named = async (tx: TenantTransaction, account: string, row: Row | null) => {
    if (!row?.enabled) return null;
    if (row.image === `media:${id}`) return { account, video: false };
    if (pageDesignEnabled() && row.background_video === `media:${id}` && await backVideoTx(tx, account, row.background_video)) return { account, video: true };
    if (!linkPageGalleryEnabled()) return null;
    const [file] = await galleryFilesTx(tx, account, readStoredGallery(row.gallery).filter((i) => i.id === id));
    return file ? { account, video: file.kind === 'video' } : null;
  };
  return await withPublicShop(handle, async (tx, accountId) => named(tx, accountId, await readRowTx(tx, accountId)))
    ?? await withStandaloneLinkPage(handle, named);
}

/** v2.4-e2: the page as stored, links capped as the public page shows them; null when there is no row. */
export async function readLinkPageTx(tx: TenantTransaction, accountId: string): Promise<{ enabled: boolean; links: PageLink[]; featuredProductIds: string[] } | null> {
  const row = await readRowTx(tx, accountId);
  if (!row) return null;
  const plus = await linkPagePlusTx(tx, accountId);
  return { enabled: row.enabled, links: readStoredLinks(row.links, maxLinksFor(plus)), featuredProductIds: ids(row.featured_product_ids) };
}
