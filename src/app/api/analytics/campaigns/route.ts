// GET /api/analytics/campaigns?preset=&from=&to=[&broadcast=<id>]
// Campaign funnel for campaigns in the range, or for one campaign
// (viewer and above; one on a channel the member may not use answers like an unknown
// id). Counts only; no recipient numbers. For a range, also the
// previous period's totals and campaign count (the Campaigns tab's deltas). While CAMPAIGN_REPORTS_ENABLED is on (backlog 312) and the
// member has the area Campaigns: `reports` for a range, and a line per A/B version for one campaign (its download).

import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { campaignFunnel } from '@/lib/analytics/queries';
import { campaignReportsEnabled } from '@/lib/analytics/report-switches';
import { areaRole } from '@/lib/auth/custom-roles';

export async function GET(request: Request) {
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params, role, customRole }) => {
    const reports = campaignReportsEnabled() && areaRole({ role, customRole }, 'campaigns') !== null;
    const broadcastId = params.get('broadcast');
    if (broadcastId) return { funnel: await campaignFunnel(tx, accountId, { broadcastId, ...(reports && { versions: true }) }) };
    const funnel = await campaignFunnel(tx, accountId, { range });
    const earlier = previousRange(range);
    const before = await campaignFunnel(tx, accountId, { range: earlier });
    return { previousRange: rangeSummary(earlier), funnel, previous: { totals: before.totals, answers: before.answers, count: before.broadcasts.length }, ...(reports && { reports: true as const }) };
  }, 'advanced_reports');
}
