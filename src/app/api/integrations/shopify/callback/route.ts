// GET /api/integrations/shopify/callback — Shopify's OAuth redirect. Verifies
// the query HMAC, the shop, the state against the signed cookie and that the
// admin who started the install is still signed in to the same workspace,
// exchanges the code, stores the encrypted token and subscribes the webhooks.
// Always redirects back to Settings with ?shopify=<outcome> (and &app_left=1 when
// the app may still be installed in the shop that was replaced). An install started on the phone
// app's hand-off page goes its own way instead (src/lib/mobile/handoff-callback.ts).

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getCurrentAccount } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { revokeAccess, registerWebhooks } from '@/lib/integrations/shopify/admin-api';
import { SHOPIFY_CANCEL_SCOPE, shopifyConfig, type ShopifyConfig } from '@/lib/integrations/shopify/config';
import { connectShopifyStore } from '@/lib/integrations/shopify/connect';
import { readState, ShopifyOAuthError, STATE_COOKIE, STATE_COOKIE_PATH, verifyCallback } from '@/lib/integrations/shopify/oauth';
import { getShopifyStore, loadShopifyToken, ShopifyStoreError, ShopifyTokenUnavailableError } from '@/lib/integrations/shopify/store';
import { SHOPIFY_SETTINGS_PATH } from '@/lib/integrations/shopify/settings-path';
import { handoffCallback, isHandoffAnswer } from '@/lib/mobile/handoff-callback';

export const runtime = 'nodejs';

/** `appLeft`: Shopify did not confirm that the app was removed from the shop this one replaced. */
function back(outcome: string, appLeft = false): NextResponse {
  const target = new URL(SHOPIFY_SETTINGS_PATH, appOrigin());
  target.searchParams.set('shopify', outcome);
  if (appLeft) target.searchParams.set('app_left', '1');
  const response = NextResponse.redirect(target, { status: 303 });
  response.cookies.set(STATE_COOKIE, '', { path: STATE_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export async function GET(request: Request) {
  const config = shopifyConfig();
  if (!config) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  const params = new URL(request.url).searchParams;
  const cookie = (await cookies()).get(STATE_COOKIE)?.value;
  const pending = readState(config.apiSecret, cookie);
  if (isHandoffAnswer(pending, params.get('state')))
    return handoffCallback(request, 'shopify', pending, { name: STATE_COOKIE, path: STATE_COOKIE_PATH }, (actor) => connect(actor, config, params, cookie));
  let ctx;
  try {
    ctx = await getCurrentAccount();
  } catch {
    return back('signed_out');
  }
  if (!hasMinRole(ctx.role, 'admin')) return back('forbidden');

  const { outcome, appLeft } = await connect(ctx, config, params, cookie);
  return back(outcome === 'plan_limit' ? 'save_failed' : outcome, appLeft);
}

/** The outcome code. The caller has checked who `actor` is and may do. */
async function connect(actor: { accountId: string; userId: string; role: AccountRole }, config: ShopifyConfig, params: URLSearchParams,
  cookie: string | undefined): Promise<{ outcome: string; appLeft?: boolean }> {
  const { accountId, userId, role } = actor, tenant = { accountId, userId, role };
  let verified;
  try {
    verified = verifyCallback({
      params,
      config,
      cookie,
      session: { accountId, userId },
    });
  } catch (error) {
    return { outcome: error instanceof ShopifyOAuthError ? error.reason : 'invalid_state' };
  }

  // The other shop this workspace has installed now, with access to uninstall the app there. Read before anything changes.
  let replaces = false;
  let previous: Awaited<ReturnType<typeof loadShopifyToken>> = null;
  try {
    const current = await withTenant(tenant, (tx) => getShopifyStore(tx, accountId));
    replaces = !!current && !current.uninstalled_at && current.shop_domain !== verified.shop;
    if (replaces) previous = await loadShopifyToken(accountId);
  } catch (error) {
    // The old shop gives us no access any more (closed, for example): that must not stop the new one.
    if (!(error instanceof ShopifyTokenUnavailableError)) {
      console.error('Shopify store could not be loaded', error instanceof Error ? error.name : 'unknown');
      return { outcome: 'save_failed' };
    }
  }

  let connected: Awaited<ReturnType<typeof connectShopifyStore>>;
  try {
    connected = await connectShopifyStore(tenant, { config, shop: verified.shop, code: verified.code });
  } catch (error) {
    if (error instanceof ShopifyOAuthError) return { outcome: 'exchange_failed' };
    if (error instanceof ShopifyStoreError && error.reason === 'connected_elsewhere') return { outcome: 'connected_elsewhere' };
    console.error('Shopify store could not be saved', error instanceof Error ? error.name : 'unknown');
    return { outcome: error instanceof PlanLimitError ? 'plan_limit' : 'save_failed' };
  }
  if (!connected) return { outcome: 'missing_scopes' };
  // Only once the new store is saved: uninstall the shop it replaced, so it stops sending events here.
  const appLeft = replaces && (!previous || (await revokeAccess(previous)) !== 'ok');

  const { failed } = await registerWebhooks({
    shop: verified.shop,
    accessToken: connected.accessToken,
    address: `${appOrigin()}/api/integrations/shopify/webhooks`,
  });
  // Saved with fewer permissions: the topics they allow are subscribed, and the person still hears what is missing.
  if (!connected.complete) return { outcome: 'missing_scopes', appLeft };
  if (failed.length) return { outcome: 'webhooks_failed', appLeft };
  // The store is connected all the same; only cancelling orders is not allowed.
  return { outcome: verified.askCancel && !connected.scopes.includes(SHOPIFY_CANCEL_SCOPE) ? 'cancel_not_allowed' : 'connected', appLeft };
}
