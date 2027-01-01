// GET /api/meta-ads/pixels?adAccountId=<id> — admin, ad management on. The Meta pixels of a linked ad account, for a
// website ad aimed at sales: { pixels: [{ id, name, lastFiredAt }] }. A read at Meta, nothing is stored. 404 not_found
// while AD_SALES_GOAL_ENABLED is off; 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_choice (not a linked
// ad account), 403, 404 not_connected, 409 token_invalid, 429, 502.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { adSalesGoalEnabled, metaAdsConfig, metaAdsManageEnabled } from '@/lib/meta-ads/config';
import { listPixelsForAd } from '@/lib/meta-ads/create';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE } from '@/lib/meta-ads/http';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const LIMIT = { limit: 30, windowMs: 60_000 };

export async function GET(request: Request) {
  try {
    if (!adSalesGoalEnabled()) return metaAdsErrorResponse('not_found');
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!metaAdsManageEnabled()) return metaAdsErrorResponse('manage_not_enabled');
    const session = await requireSession(request);
    const limit = await checkRateLimit(`metaAdsPixels:${session.userId}`, LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const adAccountId = new URL(request.url).searchParams.get('adAccountId') ?? '';
    return NextResponse.json({ pixels: await listPixelsForAd(actorOf(session), adAccountId) }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
