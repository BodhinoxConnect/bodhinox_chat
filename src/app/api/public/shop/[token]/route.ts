// GET /api/public/shop/<token>  the storefront view for one contact-bound session
// (published products, this session's cart, address, coupon and quote, and the
// one order it placed). Only sha256(token) reaches the database. A locked storefront
// plan is the plain 404 unless the session already placed its order. Both checkout pages load
// through it, so with CLICK_DETAILS_ENABLED on a person's first load is noted (checkout-links.ts);
// otherwise read-only.

import { isStorefrontTokenFormat } from '@/lib/commerce/storefront-token';
import { requireFeature } from '@/lib/billing/entitlements';
import { clickDetailsEnabled } from '@/lib/broadcasts/click-places';
import { classifyDevice, isRealClick } from '@/lib/chat-links/ref';
import { awaitsFirstOpenTx, markLinkOpened } from '@/lib/commerce/checkout-links';
import { loadSession, loadStorefrontView } from '@/lib/commerce/storefront';
import { burstAllowed, inPublicTenant, json, notFound, publicError, resolveToken, tooMany, type TokenParams } from '../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: TokenParams) {
  if (!(await burstAllowed('read', request))) return tooMany();
  try {
    const { token } = await params;
    if (!isStorefrontTokenFormat(token)) return notFound();
    const ref = await resolveToken(token, request);
    if (!ref) return notFound();
    const person = clickDetailsEnabled() && isRealClick(request, classifyDevice(request.headers.get('user-agent')));
    let firstOpen = false;
    // A session that already placed its order keeps its order page on a locked plan; browsing needs the plan.
    const view = await inPublicTenant(ref.accountId, async (tx) => {
      if (!(await loadSession(tx, ref.accountId, ref.sessionId))?.order_id) await requireFeature(tx, ref.accountId, 'storefront');
      if (person) firstOpen = await awaitsFirstOpenTx(tx, ref.accountId, ref.sessionId);
      return loadStorefrontView(tx, ref.accountId, ref.sessionId);
    }, { plan: false });
    if (!view) return notFound();
    // Not waited for, and it never throws: the page opens whether or not this can be stored.
    if (firstOpen) void markLinkOpened(ref.accountId, ref.sessionId);
    return json(view);
  } catch (error) {
    return publicError(error, 'view');
  }
}
