// POST /api/meta-ads/written/photo { id, adAccountId } — admin, CSRF. The photo of the product a kept ad was written for becomes a
// picture in the ad account's image library: 200 { hash, url, preview }. Only a photo in the workspace's own media, found by the
// server; no address is taken from the browser. No AI is asked and nothing is charged; Meta keeps one copy of the same picture.
// 404 not_found (also while AD_WRITTEN_ADS_ENABLED is off), 422 photo_unusable (none, too small, not a picture),
// 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_request / invalid_choice, 403, 409 token_invalid, 429, 502.

import { NextResponse } from 'next/server';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { adWrittenAdsEnabled, metaAdsConfig } from '@/lib/meta-ads/config';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE, requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { addProductPhoto } from '@/lib/meta-ads/written';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!adWrittenAdsEnabled()) return metaAdsErrorResponse('not_found');
    const session = await requireSession(request);
    await assertMutation(request, session);
    await requireMetaAdsPlan(session);
    const limit = await checkRateLimit(`metaAdsImage:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.id !== 'string' || typeof body.adAccountId !== 'string') return metaAdsErrorResponse('invalid_request');
    const picture = await addProductPhoto(actorOf(session), body.id, body.adAccountId);
    if (!picture) return NextResponse.json({ error: 'photo_unusable' }, { status: 422, headers: NO_STORE });
    return NextResponse.json(picture, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
