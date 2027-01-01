// GET /api/whatsapp/forms/[id]/responses/export?format=csv|xlsx&from=&to= — every response, or those of the
// chosen days (as in the list), as CSV (the default) or Excel, one column per question. 400 for another format, a
// bad day, or Excel while REPORT_XLSX_ENABLED is off. 413 for too many rows; Excel takes fewer than CSV. Admin only (bulk personal data), rate limited and audit-logged
// like the contact export; cells are formula-safe. Like the contact and Meta-leads
// exports it needs the contacts.export permission (403) and the contact_export
// plan feature (402).

import { NextResponse } from 'next/server';

import { ForbiddenError, requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { tenantOf } from '@/lib/audience/http';
import { PHONE_MASKED_MESSAGE, resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { XLSX_CONTENT_TYPE } from '@/lib/reports/xlsx';
import { exportResponses, formErrorResponse, parseResponseDates, parseResponseFormat } from '@/lib/whatsapp/forms/service';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'contacts.export');
    if (await resolvePhoneMask(tenantOf(ctx))) throw new ForbiddenError(PHONE_MASKED_MESSAGE);
    await withTenant(tenantOf(ctx), (tx) => requireFeature(tx, ctx.accountId, 'contact_export'));
    const limit = await checkRateLimit(`admin:formResponsesExport:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const query = new URL(request.url).searchParams;
    const format = parseResponseFormat(query);
    const { file } = await exportResponses(tenantOf(ctx), id, { format, ...parseResponseDates(query) });
    return new NextResponse(file, {
      headers: {
        'Content-Type': format === 'xlsx' ? XLSX_CONTENT_TYPE : 'text/csv; charset=utf-8',
        // The form name is user text, so the filename carries only the date.
        'Content-Disposition': `attachment; filename="form-responses-${new Date().toISOString().slice(0, 10)}.${format}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return formErrorResponse(error);
  }
}
