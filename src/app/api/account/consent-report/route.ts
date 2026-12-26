// GET /api/account/consent-report?from=YYYY-MM-DD&to=YYYY-MM-DD (admins and owners): opt-ins and opt-outs of those days, both
// included, in the workspace's time zone, at most 92 days:
//   200 { totals: { opted_in, opted_out }, daily: [{ day, opted_in, opted_out }], by_source: [{ source, count }] }. Counts only.
//   400 { error, code: invalid_range | range_too_long }.
//   Behind WHATSAPP_CONSENT_SETTINGS_ENABLED (404 when off, before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { AuthError } from '@/lib/auth/errors';
import { loadConsentReport, parseConsentReportRange } from '@/lib/contacts/consent-report';
import { whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-status-flag';
import { ANALYTICS_RATE_LIMIT } from '@/lib/analytics/http';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!whatsappConsentSettingsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`consentReport:${ctx.userId}`, ANALYTICS_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const range = parseConsentReportRange(new URL(request.url).searchParams);
    return NextResponse.json(await loadConsentReport(tenantOf(ctx), range), { headers });
  } catch (error) {
    if (error instanceof AuthError && error.status === 400)
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
