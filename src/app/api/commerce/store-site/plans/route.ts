// GET /api/commerce/store-site/plans — designs that go live at a set time (agents and above).   200 { plans: PublishPlan[] }
// POST /api/commerce/store-site/plans — admins:
//   { action: 'schedule', name?, draftId?, publishAt, revertAt?, expectedDraftVersion, account? }
//   { action: 'cancel' (before it starts) | 'end' (bring the shop from before back now) | 'remove' (from the list), id }   200 { plans }
// Errors: 400/402/403/404/409 { error, code, field? }. Session CSRF by the proxy (assertMutation).

import { NextResponse } from 'next/server';
import { readBoundedBody } from '@/lib/api/bounded-body';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { getPlans, parsePlanAction, runPlanAction } from '@/lib/commerce/shop-publish-plans';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json({ plans: await getPlans(tenantOf(ctx)) }, NO_STORE);
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:store-plans:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await readBoundedBody(request, 4_000).then((b) => JSON.parse(new TextDecoder().decode(b))).catch(() => null);
    const input = parsePlanAction(body);
    const plans = await runPlanAction({ ...tenantOf(ctx), userId: ctx.userId }, input);
    // Only ending a plan early changes what visitors see.
    if (input.action === 'end') revalidateShop(ctx.accountId);
    return NextResponse.json({ plans }, NO_STORE);
  } catch (error) {
    return storeErrorResponse(error);
  }
}
