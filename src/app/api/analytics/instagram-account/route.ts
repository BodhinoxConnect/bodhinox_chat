// GET /api/analytics/instagram-account?preset=&from=&to=[&account=<instagram account id>]
// v2.4-h: Instagram › Insights › Account (viewer and above; behind IG_INSIGHTS_ENABLED, 503 while off). Followers,
// new followers, reach and the audience of one Instagram account of the workspace (the chosen one, else the oldest
// connected one), from the daily job's stored rows; never a live Meta call. Counts only
// (src/lib/instagram/account-insights-report.ts). GET only: no CSRF check.
import { NextResponse } from 'next/server';
import { analyticsReport } from '@/lib/analytics/http';
import { parseInstagramAccountFilter } from '@/lib/instagram/account-filter';
import { accountInsightsReport } from '@/lib/instagram/account-insights-report';
import { instagramInsightsEnabled } from '@/lib/instagram/config';

export async function GET(request: Request) {
  if (!instagramInsightsEnabled()) return NextResponse.json({ error: 'ig_insights_not_enabled' }, { status: 503 });
  return analyticsReport(request, 'viewer', ({ tx, accountId, range, params }) =>
    accountInsightsReport(tx, accountId, range, parseInstagramAccountFilter(params.get('account'))));
}
