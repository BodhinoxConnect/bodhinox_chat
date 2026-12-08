// GET  /api/whatsapp/numbers/[id]/date-calendar — the number's date calendar (any member).
// POST /api/whatsapp/numbers/[id]/date-calendar — set it up (agent and up, rate limited); safe to call
//   twice: a second call returns the form the first made and retries the publish while it is not ready.
//   Both answer 200 { calendar: { status: 'none'|'pending'|'ready'|'rejected', reason, form_id } }.
//   404 for a number that is not the caller's; POST 409 when the number is not connected, 502 when Meta fails.
// The calendar is the one-question "Pick a date" WhatsApp form an Ask question step with the Date
// answer opens (src/lib/whatsapp/forms/date-calendar.ts). Every query runs under withTenant;
// mutation origin/CSRF is enforced by the proxy for every /api mutation. No form token is returned or logged.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getDateCalendar, setupDateCalendar } from '@/lib/whatsapp/forms/date-calendar';
import { formErrorResponse } from '@/lib/whatsapp/forms/service';

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    return NextResponse.json({ calendar: await getDateCalendar(tenantOf(ctx), id) });
  } catch (error) {
    return formErrorResponse(error);
  }
}

export async function POST(_request: Request, context: Context) {
  try {
    const ctx = await requireRole('agent');
    const limit = await checkRateLimit(`forms:date-calendar:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    return NextResponse.json({ calendar: await setupDateCalendar(tenantOf(ctx), id) });
  } catch (error) {
    return formErrorResponse(error);
  }
}
