// /api/analytics/options — what the analytics screens may show (v3.0-e).
//   GET  (viewer and above) { xlsx, replyTime[, flowReports][, teamReports] }. flowReports: true only while FLOW_REPORTS_ENABLED is on; teamReports: the same for TEAM_REPORTS_ENABLED. xlsx: Excel files and chart pictures are on
//        (REPORT_XLSX_ENABLED). replyTime: null while REPORT_BUSINESS_HOURS_ENABLED is off, else
//        { since, defaultMeasure, canEdit }; since is the workspace-local day the business-hours
//        reply time is measured from, null until an admin starts it.
//   PUT  (admins and owners) { default_measure: 'clock' | 'open' } saves the measure reports show
//        first; the first save starts measuring. 200 { replyTime }; 400 invalid body, 403 below
//        admin, 404 while the switch is off, 429 too many requests.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { withTenant } from '@/lib/db/tenant';
import { ANALYTICS_RATE_LIMIT } from '@/lib/analytics/http';
import { readReplyTimeInfo, saveReplyTimeDefault } from '@/lib/analytics/reply-open-times';
import { REPLY_MEASURES, replyOpenTimesEnabled } from '@/lib/analytics/reply-time-config';
import { teamReportsEnabled } from '@/lib/analytics/team-reports-config';
import { flowReportsEnabled, reportXlsxEnabled } from '@/lib/analytics/report-switches';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const t = getT('Validation.analytics');
const headers = { 'Cache-Control': 'private, no-store' };
const Body = z.object({ default_measure: z.enum(REPLY_MEASURES) }).strict();

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'viewer')) throw new ForbiddenError();
    const limit = await checkRateLimit(`analyticsOptions:${session.userId}`, ANALYTICS_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const replyTime = replyOpenTimesEnabled()
      ? { ...(await withTenant(session, (tx) => readReplyTimeInfo(tx, session.accountId))), canEdit: hasMinRole(session.role, 'admin') }
      : null;
    return NextResponse.json({ xlsx: reportXlsxEnabled(), replyTime, ...(flowReportsEnabled() && { flowReports: true }),
      ...(teamReportsEnabled() && { teamReports: true }) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!replyOpenTimesEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError();
    const limit = await checkRateLimit(`analyticsOptionsWrite:${session.userId}`, { limit: 10, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: t('invalidReplyMeasure') }, { status: 400 });
    const saved = await saveReplyTimeDefault(session, body.data.default_measure);
    return NextResponse.json({ replyTime: { ...saved, canEdit: true } }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
