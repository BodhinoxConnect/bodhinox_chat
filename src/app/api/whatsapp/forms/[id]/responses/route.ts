// GET /api/whatsapp/forms/[id]/responses?cursor=&limit=&from=&to= — submissions, newest first.
// from and to are days (YYYY-MM-DD) in the workspace's time zone, both included; 400 for a bad day or a start after the end.
// Any member: answers are conversation content, and every member can read the
// inbox (conversations and messages are readable to viewers too).
// 200 { responses: [{ id, created_at, contact: { id, name, phone } | null,
//   answers: { field_id: value }, labels: { field_id: label } }], next_cursor,
//   excel: true while the Excel download is on (REPORT_XLSX_ENABLED) }

import { NextResponse } from 'next/server';

import { reportXlsxEnabled } from '@/lib/analytics/report-switches';
import { requireRole } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { formErrorResponse, listResponses, parseResponseDates } from '@/lib/whatsapp/forms/service';
import { maskEmbeddedContact, resolvePhoneMask } from '@/lib/inbox/masking-apply';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const ctx = await requireRole('viewer');
    requireAreaRole(ctx, 'contacts', 'viewer'); // names, numbers and emails as typed
    const query = new URL(request.url).searchParams;
    const limit = query.get('limit');
    const page = await listResponses(tenantOf(ctx), id, {
      cursor: query.get('cursor'),
      limit: limit ? Number(limit) : null,
      ...parseResponseDates(query),
    });
    const mask = await resolvePhoneMask(tenantOf(ctx));
    return NextResponse.json({
      ...page,
      ...(mask && { responses: page.responses.map((r) => maskEmbeddedContact(r, true)) }),
      ...(reportXlsxEnabled() && { excel: true }),
    });
  } catch (error) {
    return formErrorResponse(error);
  }
}
