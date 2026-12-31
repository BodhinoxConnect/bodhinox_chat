// The backup SMS of the built-in order messages (v2.3-d).
// GET /api/commerce/order-fallbacks (agents and above): 200 { fallbacks: { enabled, messages: [{ kind, marketing, fields, fallback: { rule } | null }] } }
// PUT { kind, fallback: { rule, optOutInText? } | null } (admins; null removes the rule): 200 as GET; 400 or 409 { error, code, field }.

import { NextResponse } from 'next/server';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getOrderFallbacks, parseOrderFallback, saveOrderFallback } from '@/lib/commerce/order-fallbacks';
import { fallbackErrorResponse } from '@/lib/fallback/save';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json({ fallbacks: await getOrderFallbacks(tenantOf(ctx)) }, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:order-fallbacks:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseOrderFallback(await request.json().catch(() => null));
    return NextResponse.json({ fallbacks: await saveOrderFallback({ ...tenantOf(ctx), userId: ctx.userId }, input) }, { headers: NO_STORE });
  } catch (error) {
    return fallbackErrorResponse(error) ?? toErrorResponse(error);
  }
}
