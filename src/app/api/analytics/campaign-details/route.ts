// GET /api/analytics/campaign-details?campaignId=<uuid>
// One campaign's pause history, the reactions to its messages and the opt-outs after them (backlog 312, behind
// CAMPAIGN_REPORTS_ENABLED; 404 while it is off, before the session is read), for the campaign page. Viewer and above in Reports and
// Campaigns; a campaign with a number the member may not use answers like an unknown one (404). 503 busy as in heavy.ts.
// Counts, emojis and members' names only (src/lib/analytics/campaign-reports.ts).
import { NextResponse } from 'next/server';

import { campaignDetails } from '@/lib/analytics/campaign-reports';
import { analyticsReport } from '@/lib/analytics/http';
import { campaignReportsEnabled } from '@/lib/analytics/report-switches';

export async function GET(request: Request) {
  if (!campaignReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, params }) => ({
    details: await campaignDetails(tx, accountId, params.get('campaignId')),
  }), undefined, 'campaigns', true);
}
