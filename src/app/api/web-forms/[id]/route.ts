// GET    /api/web-forms/<id>  the form and its public URL (any member).  (v2.4-f, WEB_FORMS_ENABLED)
// PATCH  /api/web-forms/<id>  { name?, definition?, status?, reminder_enabled?, reminder_after_minutes?, reminder_text?, after_submit? } (admin).
//   after_submit: { type: 'message' } | { type: 'url', url } | { type: 'file', media_id } (backlog 189); left out, the form keeps its setting.
// DELETE /api/web-forms/<id>  the form and every draft of it (admin).
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { deleteWebForm, getWebForm, updateWebForm, webFormErrorResponse, webFormUrl } from '@/lib/web-forms/service';

type Params = { params: Promise<{ id: string }> };
const notFound = () => NextResponse.json({ code: 'not_found' }, { status: 404 });

export async function GET(_request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('viewer');
    const form = await getWebForm(tenantOf(ctx), (await params).id);
    return form ? NextResponse.json({ form, url: webFormUrl(form.public_key) }) : notFound();
  } catch (error) {
    return webFormErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`webforms:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const form = await updateWebForm(tenantOf(ctx), (await params).id, await request.json().catch(() => null));
    return form ? NextResponse.json({ form, url: webFormUrl(form.public_key) }) : notFound();
  } catch (error) {
    return webFormErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`webforms:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return (await deleteWebForm(tenantOf(ctx), (await params).id)) ? NextResponse.json({ ok: true }) : notFound();
  } catch (error) {
    return webFormErrorResponse(error);
  }
}
