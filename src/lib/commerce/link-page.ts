/**
 * The link-in-bio page of the public shop (store plan Phase 8, batch 6): /s/<handle>/links. The shop's logo and name, a short bio,
 * the admin's links in their order (plain http(s) URLs, at most 12) and up to six featured products, in the shop's theme. Admins
 * edit it (RLS and the route both check); agents read. It lives inside the shop layout, so a password or "coming soon" shop shows
 * its lock screen here too, and a page that is switched off is the plain 404.
 *
 * v2.4-e1, behind LINK_PAGE_V2_ENABLED: with the plan key link_page_plus (on for every plan) the page takes up to 100 links and
 * an optional sign-up block (link-page-signup.ts). Without the key only the first 12 stored links are shown and there is no
 * block; nothing stored is removed. With the switch off every answer here is exactly what it was before v2.4-e1.
 */
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { linkPageV2Enabled } from './link-page-config';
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
  /** v2.4-e1, only while the switch is on: the sign-up block. available = the plan has link_page_plus. */
  signup?: { available: boolean; enabled: boolean; title: string | null; ask_phone: boolean };
  /** v2.4-e1, only while the switch is on: sign-ups in the last 30 days, and the newest ones (staff add a contact by hand). */
  signups_30d?: number;
  signups?: LinkPageSignupView[];
}

export interface LinkPageSignupView { email: string; name: string | null; phone: string | null; created_at: string }

/** The newest sign-ups the settings card lists. */
export const SIGNUP_LIST_SIZE = 50;

interface Row {
  enabled: boolean; bio: string | null; links: unknown; featured_product_ids: unknown;
  signup_enabled: boolean; signup_title: string | null; signup_ask_phone: boolean;
}

/** Whether this workspace has the link page's extras (v2.4-e1): the switch and the plan key. */
export async function linkPagePlusTx(tx: TenantTransaction, accountId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!linkPageV2Enabled(env)) return false;
  return (await getEntitlements(tx, accountId)).features.link_page_plus === true;
}

const maxLinksFor = (plus: boolean) => (plus ? LINK_PAGE_LIMITS.linksPlus : LINK_PAGE_LIMITS.links);

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, LINK_PAGE_LIMITS.featured) : []);

export function getLinkPage(ctx: TenantContext): Promise<LinkPageView> {
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids, signup_enabled, signup_title, signup_ask_phone
      FROM shop_link_page WHERE account_id=${ctx.accountId}::uuid`;
    const [shop] = await tx.$queryRaw<{ handle: string; published: boolean }[]>`SELECT handle, published FROM shop_storefronts WHERE account_id=${ctx.accountId}::uuid`;
    const v2 = linkPageV2Enabled();
    const plus = v2 && await linkPagePlusTx(tx, ctx.accountId);
    const view: LinkPageView = {
      enabled: row?.enabled ?? false, bio: row?.bio ?? null, links: readStoredLinks(row?.links, maxLinksFor(plus)), featured_product_ids: ids(row?.featured_product_ids),
      url: shop?.published ? `${await shopBaseUrlTx(tx, ctx.accountId, shop.handle)}/links` : null,
    };
    if (!v2) return view;
    const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM link_page_signups
      WHERE account_id=${ctx.accountId}::uuid AND created_at > now() - interval '30 days'`;
    const recent = await tx.$queryRaw<{ email: string; name: string | null; typed_phone: string | null; created_at: Date }[]>`
      SELECT email, name, typed_phone, created_at FROM link_page_signups WHERE account_id=${ctx.accountId}::uuid
      ORDER BY created_at DESC, id DESC LIMIT ${SIGNUP_LIST_SIZE}`;
    return {
      ...view, max_links: maxLinksFor(plus),
      signup: { available: plus, enabled: row?.signup_enabled ?? false, title: row?.signup_title ?? null, ask_phone: row?.signup_ask_phone ?? false },
      signups_30d: count?.n ?? 0,
      signups: recent.map((r) => ({ email: r.email, name: r.name, phone: r.typed_phone, created_at: r.created_at.toISOString() })),
    };
  });
}

export async function saveLinkPage(ctx: TenantContext & { userId: string }, input: LinkPageInput): Promise<LinkPageView> {
  await withTenant(ctx, async (tx) => {
    if (input.links.length > LINK_PAGE_LIMITS.links || input.signup?.enabled) {
      // Only reachable while the switch is on (the route's parser caps at 12 and reads no sign-up block otherwise).
      if (!linkPageV2Enabled()) throw new StoreError('invalid', { field: input.signup ? 'signup' : 'links' });
      assertFeature(await getEntitlements(tx, ctx.accountId), 'link_page_plus');
    }
    if (input.featuredProductIds.length) {
      const found = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM shop_products
        WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${input.featuredProductIds}::uuid[])`;
      if (found.length !== input.featuredProductIds.length) throw new StoreError('invalid', { field: 'featured_product_ids' });
    }
    const { signup } = input;
    if (signup) {
      await tx.$executeRaw`INSERT INTO shop_link_page(account_id,enabled,bio,links,featured_product_ids,signup_enabled,signup_title,signup_ask_phone)
        VALUES(${ctx.accountId}::uuid,${input.enabled},${input.bio},${JSON.stringify(input.links)}::jsonb,${JSON.stringify(input.featuredProductIds)}::jsonb,
          ${signup.enabled},${signup.title},${signup.askPhone})
        ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, bio=EXCLUDED.bio, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids,
          signup_enabled=EXCLUDED.signup_enabled, signup_title=EXCLUDED.signup_title, signup_ask_phone=EXCLUDED.signup_ask_phone`;
    } else {
      await tx.$executeRaw`INSERT INTO shop_link_page(account_id,enabled,bio,links,featured_product_ids)
        VALUES(${ctx.accountId}::uuid,${input.enabled},${input.bio},${JSON.stringify(input.links)}::jsonb,${JSON.stringify(input.featuredProductIds)}::jsonb)
        ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, bio=EXCLUDED.bio, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids`;
    }
    // Counts and flags only: the labels, addresses and the sign-up title are the seller's own words and stay out of the audit trail.
    await auditStoreChange(tx, ctx, 'commerce.link_page_saved', ctx.accountId, {
      enabled: input.enabled, links: input.links.length, featured: input.featuredProductIds.length,
      ...(signup ? { signup: signup.enabled, ask_phone: signup.askPhone } : {}),
    });
  });
  return getLinkPage(ctx);
}

export interface PublicLinkPage {
  shop: PublicShop; bio: string | null; links: PageLink[]; products: PublicProduct[];
  /** v2.4-e1: the sign-up block, or null (always null while LINK_PAGE_V2_ENABLED is off). */
  signup: { title: string | null; askPhone: boolean } | null;
}

/** What a visitor sees; null when the shop is not open to them or the page is off. */
export function loadPublicLinkPage(handle: string): Promise<PublicLinkPage | null> {
  return withPublicShop(handle, async (tx, accountId) => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT enabled, bio, links, featured_product_ids, signup_enabled, signup_title, signup_ask_phone
      FROM shop_link_page WHERE account_id=${accountId}::uuid`;
    if (!row?.enabled) return null;
    const plus = await linkPagePlusTx(tx, accountId);
    const shop = await loadPublicShopTx(tx, accountId);
    if (!shop) return null;
    const wanted = ids(row.featured_product_ids);
    const found = wanted.length ? await loadProductsWith(tx, accountId, { productIds: wanted, limit: LINK_PAGE_LIMITS.featured }, (image) => shopImageUrl(handle, image.id)) : [];
    // The admin's order; a product that is no longer on sale is left out.
    const products = wanted.flatMap((id) => found.filter((p) => p.id === id));
    return {
      shop, bio: row.bio, links: readStoredLinks(row.links, maxLinksFor(plus)), products,
      signup: plus && row.signup_enabled ? { title: row.signup_title, askPhone: row.signup_ask_phone } : null,
    };
  }).then((page) => page ?? null);
}
