// /api/integrations/commerce-rules/followups — reminders 2 and 3 of a connected store's abandoned checkout (v1.4-c).
//   GET ?source=shopify|woocommerce   any member: { enabled, rule_exists, steps }; enabled is false while
//                                     COMMERCE_FOLLOWUPS_ENABLED (or, for WooCommerce, the cart switch) is off
//   PUT { source, steps: [{ templateName, templateLanguage, delayMinutes, variableMap }] }   admin; 0 to 2 steps, none = remove
//       404 switch off or no abandoned checkout rule yet (code rule_missing); 400 with a code for anything invalid
// Mutations pass the proxy's session origin/CSRF check like every dashboard route.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { commerceFollowupsEnabled, FollowupInputError, getFollowups, parseFollowupsInput, saveFollowups } from '@/lib/commerce/event-followups';
import type { CommerceSource } from '@/lib/commerce/event-rules';
import { withTenant } from '@/lib/db/tenant';
import { isCommerceSource } from '@/lib/integrations/commerce-rules';
import { wooCartEnabled } from '@/lib/integrations/woocommerce/cart-config';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'private, no-store' };
const on = (source: CommerceSource) => commerceFollowupsEnabled() && (source !== 'woocommerce' || wooCartEnabled());
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const source = new URL(request.url).searchParams.get('source');
    if (!isCommerceSource(source)) return NextResponse.json({ error: 'Invalid source', code: 'source_invalid' }, { status: 400 });
    if (!on(source)) return NextResponse.json({ enabled: false, rule_exists: false, steps: [] }, { headers: noStore });
    const saved = await withTenant(tenantOf(ctx), (tx) => getFollowups(tx, ctx.accountId, source));
    return NextResponse.json({ enabled: true, ...saved }, { headers: noStore });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    if (!commerceFollowupsEnabled()) return notFound();
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:commerceRule:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { source, steps } = parseFollowupsInput(await request.json().catch(() => null));
    if (!on(source)) return notFound();
    await withTenant(tenantOf(ctx), (tx) => saveFollowups(tx, ctx.accountId, source, steps));
    return NextResponse.json({ enabled: true, rule_exists: true, steps }, { headers: noStore });
  } catch (err) {
    if (err instanceof FollowupInputError)
      return NextResponse.json({ error: 'Invalid reminders', code: err.code }, { status: err.code === 'rule_missing' ? 404 : 400 });
    return toErrorResponse(err);
  }
}
