/**
 * v2.4-e2 (LINK_PAGE_V2_ENABLED): where a link page click goes, its day count, and the counts for staff.
 *
 * resolveLinkPageClick looks the key up against what the owner saved (the page's current links, a featured or grid-target
 * product that is on sale, a grid post's stored Instagram link, the shop home) and nothing else, so the redirect can never
 * send a visitor to an address from the request. It runs as the worker under withPublicShop (owner role, storefront feature,
 * the shop's lock), or, fix-h, under withStandaloneLinkPage when that shop is hidden (then the shop and product keys lead
 * nowhere), and with `record` adds one to the day's counter in the same transaction. Only counts are kept: no
 * address, user agent, referrer or query.
 */
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { linkPageV2Enabled } from './link-page-config';
import { linkKey, parseTargetKey, type TargetKind } from './link-page-keys';
import { readLinkPageTx, withStandaloneLinkPage } from './link-page';
import { withPublicShop } from './public-shop';
import { productPath } from './shop-paths';
import { StoreError } from './store-settings';

export interface ClickTarget {
  /** An absolute https URL (a saved link, an Instagram post) or a long shop path (/s/<handle>/...). */
  target: string;
  /** A shop page: same tab, and shortened on the shop's own address. */
  internal: boolean;
}

const INSTAGRAM_POST = /^https:\/\/(www\.)?instagram\.com\//;

async function resolveTx(tx: TenantTransaction, accountId: string, handle: string, key: string, standalone = false): Promise<ClickTarget | null> {
  const parsed = parseTargetKey(key);
  if (!parsed) return null;
  // Without a shop there is no shop or product page to open.
  if (standalone && (parsed.kind === 'shop' || parsed.kind === 'product')) return null;
  const page = await readLinkPageTx(tx, accountId);
  if (!page?.enabled) return null;
  if (parsed.kind === 'shop') return { target: `/s/${handle}`, internal: true };
  if (parsed.kind === 'link') {
    const link = page.links.find((l) => linkKey(l.url) === key);
    return link ? { target: link.url, internal: false } : null;
  }
  if (parsed.kind === 'post') {
    // Any cached post, targeted or not: the page falls back to the post when a tile's saved target stops resolving.
    const [tile] = await tx.$queryRaw<{ permalink: string }[]>`SELECT permalink FROM shop_link_page_grid
      WHERE account_id=${accountId}::uuid AND media_id=${parsed.ref}`;
    return tile && INSTAGRAM_POST.test(tile.permalink) ? { target: tile.permalink, internal: false } : null;
  }
  // A product: only one the owner put on the page (featured, or a grid tile's target), and only while it is on sale.
  const shown = page.featuredProductIds.some((id) => id.toLowerCase() === parsed.ref)
    || (await tx.$queryRaw<{ n: number }[]>`SELECT 1 AS n FROM shop_link_page_grid WHERE account_id=${accountId}::uuid AND target_key=${key} LIMIT 1`).length > 0;
  if (!shown) return null;
  const [product] = await tx.$queryRaw<{ id: string; slug: string | null }[]>`SELECT p.id::text AS id, p.slug FROM shop_products p
    WHERE p.account_id=${accountId}::uuid AND p.id=${parsed.ref}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)`;
  return product ? { target: productPath(handle, product), internal: true } : null;
}

/** Adds one click to today's (UTC) counter of this key. */
export async function recordLinkPageClickTx(tx: TenantTransaction, accountId: string, key: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO shop_link_page_clicks(account_id, day, target_key, clicks)
    VALUES (${accountId}::uuid, (now() AT TIME ZONE 'UTC')::date, ${key}, 1)
    ON CONFLICT (account_id, day, target_key) DO UPDATE SET clicks = shop_link_page_clicks.clicks + 1`;
}

/**
 * Where the key goes; null for the switch off, a hidden shop or page, or anything not saved. `record` (true, or a check
 * given the workspace, such as its rate limit) is asked only once a target is found, so an unknown shop or key writes
 * nothing anywhere; the click is then counted in the same transaction.
 */
export async function resolveLinkPageClick(handle: string, key: string,
  record: boolean | ((accountId: string) => Promise<boolean>)): Promise<ClickTarget | null> {
  if (!linkPageV2Enabled() || !parseTargetKey(key)) return null;
  const click = (standalone: boolean) => async (tx: TenantTransaction, accountId: string) => {
    const target = await resolveTx(tx, accountId, handle, key, standalone);
    if (target && (typeof record === 'function' ? await record(accountId) : record)) await recordLinkPageClickTx(tx, accountId, key);
    return { target };
  };
  // null: the shop is hidden. An open shop with an unknown key is { target: null } and never falls through.
  const found = await withPublicShop(handle, click(false)) ?? await withStandaloneLinkPage(handle, click(true));
  return found?.target ?? null;
}

// ---------------------------------------------------------------------------
// Staff view

export const STATS_RANGES = [7, 30, 90] as const;
export type StatsRange = (typeof STATS_RANGES)[number];
export const parseStatsRange = (raw: unknown): StatsRange | null => {
  const n = typeof raw === 'string' && /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  return (STATS_RANGES as readonly number[]).includes(n) ? n as StatsRange : null;
};

export interface LinkPageStats {
  total: number;
  /** UTC days with at least one click, oldest first. */
  days: { day: string; clicks: number }[];
  /** Most clicked first. label: the link's or product's current name, null for a removed one (and for posts and the shop). */
  targets: { key: string; kind: TargetKind; label: string | null; clicks: number }[];
}

/**
 * Click counts of the last `days` UTC days (today included). Agents and up; the switch off is a 404. The plan needs the online
 * store or, fix-h, the link page without one.
 */
export function getLinkPageStats(ctx: TenantContext, days: StatsRange): Promise<LinkPageStats> {
  if (!linkPageV2Enabled()) throw new StoreError('not_found');
  return withTenant(ctx, async (tx) => {
    const plan = await getEntitlements(tx, ctx.accountId);
    if (!plan.features.storefront) assertFeature(plan, 'link_page');
    const byDay = await tx.$queryRaw<{ day: string; clicks: number }[]>`SELECT day::text AS day, sum(clicks)::int AS clicks FROM shop_link_page_clicks
      WHERE account_id=${ctx.accountId}::uuid AND day > (now() AT TIME ZONE 'UTC')::date - ${days}::int GROUP BY day ORDER BY day`;
    const byKey = await tx.$queryRaw<{ key: string; clicks: number }[]>`SELECT target_key AS key, sum(clicks)::int AS clicks FROM shop_link_page_clicks
      WHERE account_id=${ctx.accountId}::uuid AND day > (now() AT TIME ZONE 'UTC')::date - ${days}::int
      GROUP BY target_key ORDER BY 2 DESC, 1 LIMIT 300`;
    const page = await readLinkPageTx(tx, ctx.accountId);
    const linkLabels = new Map((page?.links ?? []).map((l) => [linkKey(l.url), l.label]));
    const productIds = byKey.flatMap((r) => (r.key.startsWith('p-') ? [r.key.slice(2)] : []));
    const products = productIds.length
      ? await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM shop_products
          WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${productIds}::uuid[])`
      : [];
    const productNames = new Map(products.map((p) => [p.id, p.name]));
    const targets = byKey.flatMap((row) => {
      const parsed = parseTargetKey(row.key);
      if (!parsed) return [];
      const label = parsed.kind === 'link' ? linkLabels.get(row.key) ?? null : parsed.kind === 'product' ? productNames.get(parsed.ref) ?? null : null;
      return [{ key: row.key, kind: parsed.kind, label, clicks: row.clicks }];
    });
    return { total: byDay.reduce((sum, d) => sum + d.clicks, 0), days: byDay, targets };
  });
}
