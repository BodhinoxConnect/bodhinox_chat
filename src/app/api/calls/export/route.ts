// v2.0-d call history as CSV. 404 while WHATSAPP_CALLING_ENABLED is off (before the session is read).
// GET /api/calls/export?<the filters of GET /api/calls>  admin: needs the contacts.export permission and the
//     contact_export plan feature; refused for masked members and above 50,000 rows (400 too_many); rate limited;
//     audit-logged with the row count only.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { exportCallsCsv, parseCallFilter } from '@/lib/calls/call-list';
import { resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { failure, headers, json, notFound } from '../_lib/guard';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'contacts.export');
    // Admins are never masked; kept so a lower export role cannot leak numbers.
    if (await resolvePhoneMask(tenantOf(ctx))) return json({ error: 'Forbidden' }, 403);
    const limit = await checkRateLimit(`admin:callsExport:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const filter = parseCallFilter(new URL(request.url).searchParams);
    const { csv } = await exportCallsCsv({ ...tenantOf(ctx), userId: ctx.userId }, filter);
    return new NextResponse(csv, {
      headers: {
        ...headers,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="calls-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  } catch (error) {
    return failure(error);
  }
}
