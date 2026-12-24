// PATCH /api/commerce/reviews/<id> { status: "published" | "hidden" } — publish or hide a review (admins).
// PATCH /api/commerce/reviews/<id> { reply: string | null } — the shop's public answer under the review; null takes it away.
//   200 { review }; 400 invalid; 404 not_found (also another workspace's id).

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { moderateReview, replyReview } from '@/lib/commerce/review-data';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { revalidateShop } from '@/lib/commerce/shop-cache';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:reviews:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const body: unknown = await request.json().catch(() => null);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const who = { ...tenantOf(ctx), userId: ctx.userId };
    const review = 'reply' in fields ? await replyReview(who, id, fields.reply) : await moderateReview(who, id, fields.status);
    revalidateShop(ctx.accountId);
    return NextResponse.json({ review });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
