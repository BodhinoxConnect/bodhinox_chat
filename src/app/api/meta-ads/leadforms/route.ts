// POST /api/meta-ads/leadforms — admin, CSRF, ad management on. Makes a Meta
// instant form on the connected Page: { name, questions: [FULL_NAME | EMAIL |
// PHONE | CITY | COMPANY_NAME | JOB_TITLE] (needs PHONE or EMAIL),
// customQuestions?: (string | { label, options: 2-10 strings })[] (up to 5),
// higherIntent?: boolean (people check their answers before sending),
// intro?: { title, text }, privacyUrl (https), privacyText?,
// thankYouTitle?, thankYouBody?, button?: none | website | whatsapp (the Page's
// own linked number), websiteUrl? (https, needed for website),
// adAccountId?, pageId? (which login, and which of its connected Pages; else the first) }.
// 201 { form: { id, name } }.
// A name already used on the Page is refused (409 name_taken); after an unclear
// outcome the form is looked up by name instead of being made twice.
// 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_request, 403,
// 404 not_connected, 409 missing_scope / token_invalid / name_taken, 429, 502.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { metaAdsConfig, metaAdsManageEnabled } from '@/lib/meta-ads/config';
import { createPageLeadForm, parseLeadFormInput } from '@/lib/meta-ads/create';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE, requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const metaId = z.string().regex(/^\d{1,32}$/).optional();
const At = z.object({ adAccountId: metaId, pageId: metaId });

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!metaAdsManageEnabled()) return metaAdsErrorResponse('manage_not_enabled');
    const session = await requireSession(request);
    await assertMutation(request, session);
    await requireMetaAdsPlan(session);
    const limit = await checkRateLimit(`metaAdsLeadForms:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await request.json().catch(() => null);
    const input = parseLeadFormInput(body), at = At.safeParse(body);
    if (!input || !at.success) return metaAdsErrorResponse('invalid_request');
    return NextResponse.json({ form: await createPageLeadForm(actorOf(session), input, at.data) }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
