// Shared by GET /api/analytics/failures and its CSV export: 404 while FAILURE_REPORT_ENABLED is off
// (before any session read), else the failure report through analyticsReport (live session, viewer and
// above, rate limit, tenant transaction with a statement timeout, range at most 92 days).
import { NextResponse } from 'next/server';

import { failureReport } from '@/lib/analytics/failures';
import { failureReportEnabled } from '@/lib/analytics/failures-config';
import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';

export async function failuresJson(request: Request): Promise<NextResponse> {
  if (!failureReportEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params, role }) => ({
    failures: await failureReport(tx, accountId, range, insightFilters(params), role),
  }));
}
