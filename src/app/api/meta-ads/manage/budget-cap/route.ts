// PUT /api/meta-ads/manage/budget-cap { maxDailyBudget: minor units | null, currency? } — admin.
// currency: which number, needed as soon as the connected logins have ad accounts in several currencies (400 without it).
// It may also be the currency of a further ad account while several logins are on. One that no connected ad account has is
// refused (400), also with a single login; while several logins are off, one that is no login's main currency.
// Sets or clears the workspace's maximum daily budget: Bodhinox refuses any
// budget change, or resume, that would spend more per day. It does not change
// anything at Meta. Audit meta_ads.budget_cap. 200 { maxDailyBudget };
// 400 invalid_request; 404 not_connected.

import { NextResponse } from 'next/server';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE, requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { parseBudgetCap, setBudgetCap } from '@/lib/meta-ads/manage';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function PUT(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    await assertMutation(request, session);
    await requireMetaAdsPlan(session);
    if (!hasMinRole(session.role, 'admin')) return metaAdsErrorResponse('forbidden');
    const limit = await checkRateLimit(`metaAdsBudgetCap:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await request.json().catch(() => null);
    const cap = parseBudgetCap(body);
    const currency = (body as { currency?: unknown } | null)?.currency;
    if (cap === undefined || !(currency === undefined || currency === null || (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)))) return metaAdsErrorResponse('invalid_request');
    return NextResponse.json({ maxDailyBudget: await setBudgetCap(actorOf(session), cap, currency) }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
