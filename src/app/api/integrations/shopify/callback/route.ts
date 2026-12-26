// GET /api/integrations/shopify/callback — Shopify's OAuth redirect. Verifies
// the query HMAC, the shop, the state against the signed cookie and that the
// admin who started the install is still signed in to the same workspace,
// exchanges the code, stores the encrypted token and subscribes the webhooks.
// Always redirects back to Settings with ?shopify=<outcome>. An install started on the phone
// app's hand-off page goes its own way instead (src/lib/mobile/handoff-callback.ts).

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { getCurrentAccount } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { revokeAccess, registerWebhooks } from '@/lib/integrations/shopify/admin-api';
import { scopesSatisfied, shopifyConfig, type ShopifyConfig } from '@/lib/integrations/shopify/config';
import { exchangeCode, readState, ShopifyOAuthError, STATE_COOKIE, STATE_COOKIE_PATH, verifyCallback } from '@/lib/integrations/shopify/oauth';
import { loadShopifyToken, saveShopifyStore, ShopifyStoreError } from '@/lib/integrations/shopify/store';
import { SHOPIFY_SETTINGS_PATH } from '@/lib/integrations/shopify/settings-path';
import { handoffCallback, isHandoffAnswer } from '@/lib/mobile/handoff-callback';

export const runtime = 'nodejs';

function back(outcome: string): NextResponse {
  const target = new URL(SHOPIFY_SETTINGS_PATH, appOrigin());
  target.searchParams.set('shopify', outcome);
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
  const outcome = await connect(ctx, config, params, cookie);
  return back(outcome === 'plan_limit' ? 'save_failed' : outcome);
}

/** The outcome code. The caller has checked who `actor` is and may do. */
async function connect(actor: { accountId: string; userId: string; role: AccountRole }, config: ShopifyConfig, params: URLSearchParams, cookie: string | undefined): Promise<string> {
  const { accountId, userId, role } = actor;
  let verified;
  try {
    verified = verifyCallback({ params, config, cookie, session: { accountId, userId } });
  } catch (error) {
    return error instanceof ShopifyOAuthError ? error.reason : 'invalid_state';
  }

  let token;
  try {
    token = await exchangeCode({ config, shop: verified.shop, code: verified.code });
  } catch {
    return 'exchange_failed';
  }
  if (!scopesSatisfied(config.scopes, token.scopes)) {
    await revokeAccess({ shop: verified.shop, accessToken: token.accessToken });
    return 'missing_scopes';
  }

  // The store this workspace has installed now. Unknown (lookup failed) means
  // nothing is revoked: revoking the new token of the same shop would uninstall it.
  let previous: Awaited<ReturnType<typeof loadShopifyToken>>;
  try {
    previous = await loadShopifyToken(accountId);
  } catch (error) {
    console.error('Shopify store could not be loaded', error instanceof Error ? error.name : 'unknown');
    return 'save_failed';
  }
  const sameShop = !!previous && previous.shop === verified.shop;

  try {
    await withTenant({ accountId, userId, role }, (tx) => saveShopifyStore(tx, accountId, { shop: verified.shop, accessToken: token.accessToken, scopes: token.scopes }));
  } catch (error) {
    // Nothing was saved: the working store stays installed, and a new shop's token is not left live.
    if (!sameShop) await revokeAccess({ shop: verified.shop, accessToken: token.accessToken });
    if (error instanceof ShopifyStoreError && error.reason === 'connected_elsewhere') return 'connected_elsewhere';
    console.error('Shopify store could not be saved', error instanceof Error ? error.name : 'unknown');
    return error instanceof PlanLimitError ? 'plan_limit' : 'save_failed';
  }
  // Only once the new store is saved: uninstall the shop it replaced, so it stops sending events here.
  if (previous && previous.shop !== verified.shop) await revokeAccess(previous);

  const { failed } = await registerWebhooks({
    shop: verified.shop,
    accessToken: token.accessToken,
    address: `${appOrigin()}/api/integrations/shopify/webhooks`,
  });
  return failed.length ? 'webhooks_failed' : 'connected';
}
