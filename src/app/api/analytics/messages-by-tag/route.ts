// GET /api/analytics/messages-by-tag?preset=&from=&to=&channel=&number=
// Messages sent outside campaigns, by the customers' tags of today (backlog 312, behind CAMPAIGN_REPORTS_ENABLED; 404 while it is off,
// before the session is read), for Analytics > Campaigns and on the plans of that page. Viewer and above in Reports, Campaigns and
// Contacts (tag names); a member limited to some channels gets the messages of those only, and 403 for a filter on another number.
// 400 range_too_long above 90 days, 503 busy as in heavy.ts. Tag names and counts only (src/lib/analytics/campaign-reports.ts).
import { NextResponse } from 'next/server';

import { messagesByTag } from '@/lib/analytics/campaign-reports';
import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';
import { campaignReportsEnabled } from '@/lib/analytics/report-switches';
import { requireAreaRole } from '@/lib/auth/custom-roles';

export async function GET(request: Request) {
  if (!campaignReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params, role, customRole }) => {
    requireAreaRole({ role, customRole }, 'contacts', 'viewer');
    return { report: await messagesByTag(tx, accountId, range, insightFilters(params)) };
  }, 'advanced_reports', 'campaigns', true);
}
