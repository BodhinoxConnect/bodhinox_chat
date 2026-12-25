// POST /api/meta-ads/reach { adAccountId, countries, ageMin, ageMax, genders,
// audienceIds, excludedAudienceIds, interests, places, locales, placements } —
// admin, CSRF. About how many people the audience in Create ad could reach, as
// Meta estimates it. Nothing is created or changed; it is a POST only because
// the audience is too long for a URL. 200 { estimate: { low, high } | null }.
// 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_request /
// invalid_choice, 403, 404 not_connected, 409 token_invalid, 429, 502.

import { NextResponse } from 'next/server';
import { readBoundedBody } from '@/lib/api/bounded-body';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { estimateAdReach, parseAdReachInput } from '@/lib/meta-ads/create';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE } from '@/lib/meta-ads/http';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';
/** Meta limits these per ad account: a person checking sizes, not a loop. */
const LIMIT = { limit: 30, windowMs: 60_000 };
const BODY_LIMIT = 32 * 1024;

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    await assertMutation(request, session);
    const limit = await checkRateLimit(`metaAdsReach:${session.userId}`, LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const text = new TextDecoder().decode(await readBoundedBody(request, BODY_LIMIT));
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* refused below */ }
    const input = parseAdReachInput(body);
    if (!input) return metaAdsErrorResponse('invalid_request');
    return NextResponse.json({ estimate: await estimateAdReach(actorOf(session), input) }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
