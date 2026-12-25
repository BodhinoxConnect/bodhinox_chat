// GET /api/commerce/store-site/drafts — the named drafts and preview links of the shop (agents and above; the links' addresses are
// for admins only).   200 DraftsView
// POST /api/commerce/store-site/drafts — one change (admins), see DraftAction in shop-drafts.ts:
//   save (the working draft under a name, or over a named one), load (into the working draft), rename, duplicate, delete,
//   link / unlink (a preview link), name_version.   200 DraftsView & { loaded }
// save and load compare expectedDraftVersion and account like the theme route. Errors: 400/402/403/404/409 { error, code, field? }.
// Session CSRF by the proxy (assertMutation). The live shop never changes here.

import { NextResponse } from 'next/server';
import { readBoundedBody } from '@/lib/api/bounded-body';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { getDrafts, parseDraftAction, runDraftAction } from '@/lib/commerce/shop-drafts';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json(await getDrafts(tenantOf(ctx)), NO_STORE);
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:store-drafts:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await readBoundedBody(request, 4_000).then((b) => JSON.parse(new TextDecoder().decode(b))).catch(() => null);
    return NextResponse.json(await runDraftAction({ ...tenantOf(ctx), userId: ctx.userId }, parseDraftAction(body)), NO_STORE);
  } catch (error) {
    return storeErrorResponse(error);
  }
}
