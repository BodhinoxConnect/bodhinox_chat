// POST /api/integrations/shopify/install { shop, allow_cancel? } — admin. Starts the Shopify
// OAuth install: returns { url } (the store's authorize page) and sets the
// signed, httpOnly state cookie the callback checks. 503 when the Shopify app
// is not configured.
// allow_cancel: true (B02 329 c, with SHOPIFY_ORDER_CANCEL_ENABLED): sends the admin of the store that is
// connected here through the same page for one permission more, write_orders; 409 not_connected for any
// other shop. A connected store that has the permission is always asked for it again, because a
// new approval replaces the old one and would drop it.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { allowsOrderCancel, shopifyConfig, shopifyOrderCancelEnabled } from '@/lib/integrations/shopify/config';
import { getShopifyStore } from '@/lib/integrations/shopify/store';
import {
  buildInstallUrl, newStateNonce, normalizeShopDomain, signState, STATE_COOKIE, STATE_COOKIE_PATH, STATE_TTL_MS,
} from '@/lib/integrations/shopify/oauth';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  try {
    const config = shopifyConfig();
    if (!config) return NextResponse.json({ error: 'not_configured' }, { status: 503, headers });
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`shopifyInstall:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { shop?: unknown; allow_cancel?: unknown } | null;
    const shop = normalizeShopDomain(body?.shop);
    if (!shop) return NextResponse.json({ error: 'invalid_shop' }, { status: 400, headers });
    let askCancel = false;
    if (shopifyOrderCancelEnabled()) {
      const store = await withTenant(tenantOf(ctx), (tx) => getShopifyStore(tx, ctx.accountId));
      const connected = store && !store.uninstalled_at && store.shop_domain === shop ? store : null;
      if (body?.allow_cancel === true && !connected) return NextResponse.json({ error: 'not_connected' }, { status: 409, headers });
      askCancel = Boolean(connected && (body?.allow_cancel === true || allowsOrderCancel(connected.scopes)));
    }
    const origin = appOrigin();
    const nonce = newStateNonce();
    const expiresAt = Date.now() + STATE_TTL_MS;
    const url = buildInstallUrl({ config, shop, redirectUri: `${origin}/api/integrations/shopify/callback`, state: nonce, askCancel });
    const response = NextResponse.json({ url }, { headers });
    response.cookies.set(STATE_COOKIE, signState(config.apiSecret, { nonce, shop, accountId: ctx.accountId, userId: ctx.userId, expiresAt, askCancel }), {
      httpOnly: true,
      secure: origin.startsWith('https:'),
      // The callback is a top-level navigation from Shopify, which Lax allows.
      sameSite: 'lax',
      path: STATE_COOKIE_PATH,
      maxAge: Math.floor(STATE_TTL_MS / 1000),
    });
    return response;
  } catch (error) {
    return toErrorResponse(error);
  }
}
