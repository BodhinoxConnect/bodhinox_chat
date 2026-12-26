// GET /api/analytics/flow-versions?preset=&from=&to=&flow=<id>[&version=<id|none>[&with=<id|none>]][&goal=step:<key>|event:<id>]
// Two versions of a flow side by side and a goal (backlog 316, behind FLOW_REPORTS_ENABLED; 404 while it is off).
// 503 busy when two heavy reports run already and none ends in time (heavy.ts).
// Viewer and above in Reports, like GET /api/analytics/flows. Counts, step keys and names of conversion events only.

import { NextResponse } from 'next/server';

import { flowReport } from '@/lib/analytics/flow-report';
import { analyticsReport } from '@/lib/analytics/http';
import { flowReportsEnabled } from '@/lib/analytics/report-switches';

export async function GET(request: Request) {
  if (!flowReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params }) => ({
    report: await flowReport(tx, accountId, range, {
      flowId: params.get('flow'), first: params.get('version'), second: params.get('with'), goal: params.get('goal'),
    }),
  }), undefined, undefined, true);
}
