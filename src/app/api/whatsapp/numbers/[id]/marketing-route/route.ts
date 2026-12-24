// v1.4-e Meta's optimised marketing delivery for one number. 404 on every method while WHATSAPP_MARKETING_API_ENABLED is off.
// GET  /api/whatsapp/numbers/[id]/marketing-route  any member: { marketing_route: { enabled, activity_sharing, status,
//      status_checked_at, refused_at, refused_code, active } } from the database only.
// PUT  { enabled?: boolean, activity_sharing?: boolean } (at least one)  admins: save the choice; never calls Meta.
// POST  admins: Check, i.e. read Meta's onboarding state and store it.
// The access token never leaves the server; responses carry booleans, dates and Meta enums.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { getCurrentAccount, requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  getMarketingRouteView, marketingApiEnabled, MarketingRouteError, recheckMarketingRoute, setMarketingRoute, type MarketingRouteView,
} from '@/lib/whatsapp/marketing-route';
import { NoNumberError } from '@/lib/whatsapp/numbers';

const tn = getT('whatsappNumbers');
const headers = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ enabled: z.boolean().optional(), activity_sharing: z.boolean().optional() }).strict()
  .refine((b) => b.enabled !== undefined || b.activity_sharing !== undefined);

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });
const ok = (marketing_route: MarketingRouteView) => NextResponse.json({ marketing_route }, { headers });

function failure(error: unknown): NextResponse {
  if (error instanceof NoNumberError) {
    return NextResponse.json({ error: tn(error.messageKey.replace(/^whatsappNumbers\./, '')) },
      { status: error.reason === 'disconnected' ? 409 : 404, headers });
  }
  if (error instanceof MarketingRouteError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
  }
  return toErrorResponse(error);
}

/** Admin + CSRF + rate limit, in that order (number settings have no finer permission). */
async function adminGuard(request: Request): Promise<AccountContext | Response> {
  const ctx = await requireRole('admin');
  await assertMutation(request, await requireSession(request));
  const limit = await checkRateLimit(`marketingRoute:${ctx.userId}`, RATE_LIMITS.adminAction);
  if (!limit.success) return rateLimitResponse(limit);
  return ctx;
}

export async function GET(_request: Request, { params }: Params) {
  if (!marketingApiEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const id = (await params).id;
    return ok(await withTenant(tenantOf(ctx), (tx) => getMarketingRouteView(tx, ctx.accountId, id)));
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  if (!marketingApiEnabled()) return notFound();
  try {
    const ctx = await adminGuard(request);
    if (ctx instanceof Response) return ctx;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: tn('marketingRoute.errors.invalid'), code: 'invalid' }, { status: 400, headers });
    return ok(await setMarketingRoute({ ...tenantOf(ctx), userId: ctx.userId }, (await params).id, parsed.data));
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  if (!marketingApiEnabled()) return notFound();
  try {
    const ctx = await adminGuard(request);
    if (ctx instanceof Response) return ctx;
    return ok(await recheckMarketingRoute({ ...tenantOf(ctx), userId: ctx.userId }, (await params).id));
  } catch (error) {
    return failure(error);
  }
}
