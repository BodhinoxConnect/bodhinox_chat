// Shared by GET /api/analytics/campaigns/combined and its CSV export: 404 while CAMPAIGN_FAILURE_TAG_ENABLED is
// off (before any session read), else the combined report through analyticsReport (live session, viewer and
// above, rate limit, tenant transaction with a statement timeout).
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { combinedReport, parseCombinedScope } from '@/lib/broadcasts/combined-report';
import { campaignFailureTagEnabled } from '@/lib/broadcasts/failure-tag-flag';

export async function combinedJson(request: Request): Promise<NextResponse> {
  if (!campaignFailureTagEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, params }) => ({
    combined: await combinedReport(tx, accountId, parseCombinedScope(params)),
  }));
}
