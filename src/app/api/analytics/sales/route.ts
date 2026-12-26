// GET /api/analytics/sales?preset=&from=&to=[&pipeline=<id>]
// The Sales report (backlog 319, behind SALES_REPORTS_ENABLED; 404 while it is off, before the session is read): deals
// won and lost per person, win rate, funnel and time per stage of one pipeline (src/lib/analytics/sales.ts). Without
// `pipeline`: the first one, as on the board. Viewer and above in Reports and in Deals; owners and admins see everybody,
// others their own won and lost deals. Needs the advanced_reports plan feature, like Team. 404 for a pipeline that is not
// here; 400 range_too_long above 20,000 deals. Names of members, stages and pipelines and figures only.
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { salesReport } from '@/lib/analytics/sales';
import { salesReportsEnabled } from '@/lib/analytics/sales-config';

export async function GET(request: Request) {
  if (!salesReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, userId, role, range, params }) => ({
    sales: await salesReport(tx, { accountId, userId, role, range, pipelineId: params.get('pipeline') || null }),
  }), 'advanced_reports', 'deals');
}
