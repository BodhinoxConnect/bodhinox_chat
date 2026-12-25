// GET  /api/web-forms  every web form with its public url and its finished and open draft counts (any member).  (v2.4-f, WEB_FORMS_ENABLED)
// POST /api/web-forms { name, definition? }  a new draft-status form (admin). 201 { form }; 400 { code }; 422 { code, errors }; 409 limit.
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { createWebForm, listWebForms, webFormErrorResponse, webFormUrl } from '@/lib/web-forms/service';

const notFound = () => NextResponse.json({ code: 'not_found' }, { status: 404 });

export async function GET() {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('viewer');
    const forms = await listWebForms(tenantOf(ctx));
    return NextResponse.json({ forms: forms.map((form) => ({ ...form, url: webFormUrl(form.public_key) })) });
  } catch (error) {
    return webFormErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`webforms:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null) as { name?: unknown; definition?: unknown } | null;
    if (!body || typeof body !== 'object') return NextResponse.json({ code: 'invalid' }, { status: 400 });
    return NextResponse.json({ form: await createWebForm(tenantOf(ctx), { name: body.name, definition: body.definition }) }, { status: 201 });
  } catch (error) {
    return webFormErrorResponse(error);
  }
}
