// GET   /api/web-forms/settings  { answer_retention_days } (any member).  (WEB_FORMS_ENABLED)
// PATCH /api/web-forms/settings  { answer_retention_days }: days finished answers with no contact are kept, 30 to 730 (admin).
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { getWebFormSettings, updateWebFormSettings, webFormErrorResponse } from '@/lib/web-forms/service';

const notFound = () => NextResponse.json({ code: 'not_found' }, { status: 404 });

export async function GET() {
  if (!webFormsEnabled()) return notFound();
  try {
    return NextResponse.json(await getWebFormSettings(tenantOf(await requireRole('viewer'))));
  } catch (error) {
    return webFormErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`webforms:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await updateWebFormSettings(tenantOf(ctx), await request.json().catch(() => null)));
  } catch (error) {
    return webFormErrorResponse(error);
  }
}
