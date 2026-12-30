import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { revokeAccess } from './admin-api';
import { scopesSatisfied, shopifyExpiringTokensEnabled, type ShopifyConfig } from './config';
import { exchangeCode } from './oauth';
import { lockShopTokens, resolveShopifyStores, saveShopifyStore, ShopifyStoreError } from './store';

/** The wait for the lock, the exchange and an uninstall together. */
const CONNECT_TIMEOUT_MS = 60_000;

/**
 * Exchanges a verified authorization code and saves the store, for the signed-in admin of `ctx`.
 *
 * All of it happens under the shop's token lock: a new connection ends the renewal tokens Shopify gave out before, so a renewal in between
 * would leave us with a pair that no longer works. For the same reason a shop that another workspace has is refused before the exchange, and
 * the app is uninstalled again after a failure only when no workspace has the shop: an existing connection is always kept.
 *
 * Returns the new access token and what was granted once the store is saved (`complete`: every permission of the usual list), or null when it was not saved because Shopify did not
 * grant every permission. Throws ShopifyStoreError, ShopifyOAuthError (the
 * exchange failed) or a database error.
 */
export async function connectShopifyStore(
  ctx: TenantContext, input: { config: ShopifyConfig; shop: string; code: string; fetchImpl?: typeof fetch },
): Promise<{ accessToken: string; scopes: string[]; complete: boolean } | null> {
  const { config, shop, code, fetchImpl } = input;
  return withTenant(ctx, async (tx) => {
    await lockShopTokens(tx, shop);
    const connected = (await resolveShopifyStores(shop)).filter((store) => store.active);
    if (connected.some((store) => store.account_id !== ctx.accountId)) throw new ShopifyStoreError('connected_elsewhere');
    const { accessToken, scopes, renewal } = await exchangeCode({ config, shop, code, expiring: shopifyExpiringTokensEnabled(), fetchImpl });
    const complete = scopesSatisfied(config.scopes, scopes);
    if (!complete && !connected.length) {
      await revokeAccess({ shop, accessToken, fetchImpl });
      return null;
    }
    try {
      // With fewer permissions too, when the store was already connected here: Shopify has just ended the stored renewal token.
      await saveShopifyStore(tx, ctx.accountId, { shop, accessToken, scopes, renewal });
    } catch (error) {
      // Nothing is saved: do not leave the app installed in a shop that nobody here has. Not known means somebody may have it.
      const held = await resolveShopifyStores(shop).then((stores) => stores.some((store) => store.active), () => true);
      if (!held) await revokeAccess({ shop, accessToken, fetchImpl });
      throw error;
    }
    return { accessToken, scopes, complete };
  }, undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
}
