// GET /api/web-forms/<id>/responses?status=open|finished&cursor=<draft id>  (any member; v2.4-f, WEB_FORMS_ENABLED)
//   200 { drafts: [...], next } in pages of 50, newest first. Answers are shown to members as the form's responses.
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { listWebFormDrafts, webFormErrorResponse } from '@/lib/web-forms/service';

type Params = { params: Promise<{ id: string }> };
const notFound = () => NextResponse.json({ code: 'not_found' }, { status: 404 });

export async function GET(request: Request, { params }: Params) {
  if (!webFormsEnabled()) return notFound();
  try {
    const ctx = await requireRole('viewer');
    requireAreaRole(ctx, 'contacts', 'viewer'); // names, numbers and emails as typed
    const query = new URL(request.url).searchParams;
    const status = query.get('status');
    if (status !== null && status !== 'open' && status !== 'finished') return NextResponse.json({ code: 'invalid' }, { status: 400 });
    const page = await listWebFormDrafts(tenantOf(ctx), (await params).id, { status: status ?? undefined, cursor: query.get('cursor') });
    return page ? NextResponse.json(page) : notFound();
  } catch (error) {
    return webFormErrorResponse(error);
  }
}
