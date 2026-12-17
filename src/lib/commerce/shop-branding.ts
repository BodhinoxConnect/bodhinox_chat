/**
 * No Bodhinox name on the shop (v1.4-g): who has it, read for the public pages and emails, and the admin's setting.
 *
 * A shop is unbranded when the switch is on, an admin chose it (shop_storefronts.hide_branding) and the plan has `shop_unbranded`.
 * The plan is checked on every read, so losing it brings the name back (the shop's own pages after their data cache, 90 seconds).
 * With the switch off nothing here touches the database. Do not import public-shop.ts: it imports this file.
 */
import { cache } from 'react';
import { ForbiddenError } from '@/lib/auth/errors';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { readUnsubscribeToken } from './email-send';
import { BRANDED, shopBranding, shopWhiteLabelEnabled, UNKNOWN_SHOP, type ShopBranding } from './shop-branding-config';
import { readThemeSettings } from './shop-templates';
import { auditStoreChange, StoreError } from './store-settings';
import { isStorefrontTokenFormat, storefrontTokenHash } from './storefront-token';

async function hiddenTx(tx: TenantTransaction, accountId: string): Promise<boolean | null> {
  const [row] = await tx.$queryRaw<{ hide_branding: boolean }[]>`SELECT hide_branding FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  return row?.hide_branding ?? null;
}

/** Whether buyers of this workspace see no Bodhinox name now. */
export async function shopUnbrandedTx(tx: TenantTransaction, accountId: string): Promise<boolean> {
  if (!shopWhiteLabelEnabled() || !(await hiddenTx(tx, accountId))) return false;
  return (await getEntitlements(tx, accountId)).features.shop_unbranded === true;
}

/** The branding of a page outside /s/<handle> (order links, unsubscribe). */
export async function shopBrandingTx(tx: TenantTransaction, accountId: string): Promise<ShopBranding> {
  if (!(await shopUnbrandedTx(tx, accountId))) return BRANDED;
  const [row] = await tx.$queryRaw<{ handle: string; published: boolean; theme: unknown }[]>`
    SELECT handle, published, theme FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  return row ? shopBranding({ unbranded: true, handle: row.handle, logo: readThemeSettings(row.theme).logo, logoPublic: row.published }) : BRANDED;
}

/** A page must open whatever happens here: any failure is "branded". The log names the step, never the token. `unknown`: no workspace. */
async function forPage(code: string, unknown: ShopBranding, accountOf: () => Promise<string | null>): Promise<ShopBranding> {
  if (!shopWhiteLabelEnabled()) return BRANDED;
  try {
    const accountId = await accountOf();
    return accountId ? await withTenant({ accountId, role: 'owner' }, (tx) => shopBrandingTx(tx, accountId), getWorkerPrisma()) : unknown;
  } catch {
    console.error(`[shop-branding] ${code}`);
    return BRANDED;
  }
}

/**
 * /shop/<token>: the token names the workspace. No side effects (link-preview crawlers open the page). An expired or revoked link
 * no longer names one, so it gets the plain title and icon. The caller limits requests: each call is a database lookup.
 */
export const brandingForOrderToken = cache((token: string): Promise<ShopBranding> => forPage('order_link_failed', UNKNOWN_SHOP, async () => {
  if (!isStorefrontTokenFormat(token)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text FROM resolve_storefront_token(${storefrontTokenHash(token)})`;
  return hit?.account_id ?? null;
}));

/** /unsubscribe/<handle>?t=<token>: the signed token names the workspace, never the handle in the address. */
export const brandingForUnsubscribeToken = cache((token: unknown): Promise<ShopBranding> =>
  forPage('unsubscribe_failed', BRANDED, async () => readUnsubscribeToken(token)?.accountId ?? null));

// ---------------------------------------------------------------------------
// Staff

/** hidden: the saved choice; allowed: the plan includes it. */
export interface ShopBrandingSetting { hidden: boolean; allowed: boolean }

/** The setting for the seller's store screen; null while the switch is off. */
export async function shopBrandingSettingTx(tx: TenantTransaction, accountId: string): Promise<ShopBrandingSetting | null> {
  if (!shopWhiteLabelEnabled()) return null;
  return { hidden: (await hiddenTx(tx, accountId)) ?? false, allowed: (await getEntitlements(tx, accountId)).features.shop_unbranded === true };
}

/** Save the choice (admins; the app role's row security and column grants enforce it too). Switching it off needs no plan feature. */
export async function saveShopBranding(ctx: TenantContext & { userId: string }, hide: boolean): Promise<ShopBrandingSetting> {
  return withTenant(ctx, async (tx) => {
    const plan = await getEntitlements(tx, ctx.accountId);
    assertFeature(plan, 'storefront');
    if (hide) assertFeature(plan, 'shop_unbranded');
    const [row] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${ctx.accountId}::uuid FOR UPDATE`;
    if (!row) {
      // Row security hides the row from the lock for anyone below an admin: a shop that exists is a refusal, not "not set up".
      if ((await hiddenTx(tx, ctx.accountId)) !== null) throw new ForbiddenError('Insufficient workspace role');
      throw new StoreError('shop_not_set_up');
    }
    const changed = await tx.$executeRaw`UPDATE shop_storefronts SET hide_branding=${hide} WHERE account_id=${ctx.accountId}::uuid`;
    if (changed !== 1) throw new ForbiddenError('Insufficient workspace role');
    await auditStoreChange(tx, ctx, 'commerce.shop_branding_updated', ctx.accountId, { hide_branding: hide });
    return { hidden: hide, allowed: plan.features.shop_unbranded === true };
  });
}
