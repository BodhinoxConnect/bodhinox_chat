// GET /api/public/shop/<token>  the storefront view for one contact-bound session
// (published products, this session's cart, address, coupon and quote, and the
// one order it placed). Only sha256(token) reaches the database. Read-only. A
// locked storefront plan is the plain 404 unless the session already placed its order.

import { isStorefrontTokenFormat } from '@/lib/commerce/storefront-token';
import { requireFeature } from '@/lib/billing/entitlements';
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
    // A session that already placed its order keeps its order page on a locked plan; browsing needs the plan.
    const view = await inPublicTenant(ref.accountId, async (tx) => {
      if (!(await loadSession(tx, ref.accountId, ref.sessionId))?.order_id) await requireFeature(tx, ref.accountId, 'storefront');
      return loadStorefrontView(tx, ref.accountId, ref.sessionId);
    }, { plan: false });
    return view ? json(view) : notFound();
  } catch (error) {
    return publicError(error, 'view');
  }
}
