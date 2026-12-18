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
 */
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { linkPageV2Enabled } from './link-page-config';
import type { PublicLinkPageExtras } from './link-page-grid';
import { shopBaseUrlTx } from './shop-base-url';
import { LINK_PAGE_LIMITS, readStoredLinks, type LinkPageInput, type PageLink } from './link-page-rules';
import { loadPublicShopTx, withPublicShop, type PublicProduct, type PublicShop } from './public-shop';
import { shopImageUrl } from './shop-images';
import { loadProductsWith } from './shop-products';
import { auditStoreChange, StoreError } from './store-settings';

export interface LinkPageView {
  enabled: boolean;
  bio: string | null;
  links: PageLink[];
  featured_product_ids: string[];
  /** The public address, once the shop is published. */
  url: string | null;
  /** v2.4-e1, only while LINK_PAGE_V2_ENABLED is on: the most links this workspace may save (12, or 100 with link_page_plus). */
  max_links?: number;
}

interface Row { enabled: boolean; bio: string | null; links: unknown; featured_product_ids: unknown }

/** Whether this workspace has the link page's extras (v2.4-e1): the switch and the plan key. */
export async function linkPagePlusTx(tx: TenantTransaction, accountId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!linkPageV2Enabled(env)) return false;
  return (await getEntitlements(tx, accountId)).features.link_page_plus === true;
}

const maxLinksFor = (plus: boolean) => (plus ? LINK_PAGE_LIMITS.linksPlus : LINK_PAGE_LIMITS.links);

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, LINK_PAGE_LIMITS.featured) : []);

export function getLinkPage(ctx: TenantContext): Promise<LinkPageView> {
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids FROM shop_link_page WHERE account_id=${ctx.accountId}::uuid`;
    const [shop] = await tx.$queryRaw<{ handle: string; published: boolean }[]>`SELECT handle, published FROM shop_storefronts WHERE account_id=${ctx.accountId}::uuid`;
    const plus = await linkPagePlusTx(tx, ctx.accountId);
    const view: LinkPageView = {
      enabled: row?.enabled ?? false, bio: row?.bio ?? null, links: readStoredLinks(row?.links, maxLinksFor(plus)), featured_product_ids: ids(row?.featured_product_ids),
      url: shop?.published ? `${await shopBaseUrlTx(tx, ctx.accountId, shop.handle)}/links` : null,
    };
    return linkPageV2Enabled() ? { ...view, max_links: maxLinksFor(plus) } : view;
  });
}

export async function saveLinkPage(ctx: TenantContext & { userId: string }, input: LinkPageInput): Promise<LinkPageView> {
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
    await tx.$executeRaw`INSERT INTO shop_link_page(account_id,enabled,bio,links,featured_product_ids)
      VALUES(${ctx.accountId}::uuid,${input.enabled},${input.bio},${JSON.stringify(links)}::jsonb,${JSON.stringify(input.featuredProductIds)}::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, bio=EXCLUDED.bio, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids`;
    // Counts only: the labels and addresses are the seller's own words and stay out of the audit trail.
    await auditStoreChange(tx, ctx, 'commerce.link_page_saved', ctx.accountId, { enabled: input.enabled, links: input.links.length, featured: input.featuredProductIds.length });
  });
  return getLinkPage(ctx);
}

export interface PublicLinkPage { shop: PublicShop; bio: string | null; links: PageLink[]; products: PublicProduct[]; extras?: PublicLinkPageExtras }

/**
 * What a visitor sees; null when the shop is not open to them or the page is off. v2.4-e2: `extras` (the page passes
 * loadPublicExtrasTx only while LINK_PAGE_V2_ENABLED is on) adds the grid and the web form block in the same transaction.
 */
export function loadPublicLinkPage(handle: string, extras?: (tx: TenantTransaction, accountId: string) => Promise<PublicLinkPageExtras>): Promise<PublicLinkPage | null> {
  return withPublicShop(handle, async (tx, accountId) => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids FROM shop_link_page WHERE account_id=${accountId}::uuid`;
    if (!row?.enabled) return null;
    const plus = await linkPagePlusTx(tx, accountId);
    const shop = await loadPublicShopTx(tx, accountId);
    if (!shop) return null;
    const wanted = ids(row.featured_product_ids);
    const found = wanted.length ? await loadProductsWith(tx, accountId, { productIds: wanted, limit: LINK_PAGE_LIMITS.featured }, (image) => shopImageUrl(handle, image.id)) : [];
    // The admin's order; a product that is no longer on sale is left out.
    const products = wanted.flatMap((id) => found.filter((p) => p.id === id));
    const page: PublicLinkPage = { shop, bio: row.bio, links: readStoredLinks(row.links, maxLinksFor(plus)), products };
    return extras ? { ...page, extras: await extras(tx, accountId) } : page;
  }).then((page) => page ?? null);
}

/** v2.4-e2: the page as stored, links capped as the public page shows them; null when there is no row. */
export async function readLinkPageTx(tx: TenantTransaction, accountId: string): Promise<{ enabled: boolean; links: PageLink[]; featuredProductIds: string[] } | null> {
  const [row] = await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids FROM shop_link_page WHERE account_id=${accountId}::uuid`;
  if (!row) return null;
  const plus = await linkPagePlusTx(tx, accountId);
  return { enabled: row.enabled, links: readStoredLinks(row.links, maxLinksFor(plus)), featuredProductIds: ids(row.featured_product_ids) };
}
