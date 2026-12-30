// GET /api/analytics/template-details?templateId=<uuid>[&with=<uuid>,...]&preset=&from=&to=
// Where a template was sent from, what was not delivered and why, a cost estimate, and up to four templates beside it (backlog 327,
// behind TEMPLATE_REPORTS_ENABLED; 404 while it is off). 503 busy when two heavy reports run already and none ends in time (heavy.ts).
// Viewer and above in Reports, like GET /api/analytics/templates; a member limited to some channels gets the figures of those only.
// The cost: owners and admins; a custom role needs Manage in Reports and in Billing, like the spend report. Counts and amounts only.

import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { templateReportsEnabled } from '@/lib/analytics/report-switches';
import { templateReport } from '@/lib/analytics/template-report';
import { areaRole } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';

export async function GET(request: Request) {
  if (!templateReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params, role, customRole }) => {
    const billing = areaRole({ role, customRole }, 'billing');
    return { report: await templateReport(tx, accountId, range, { templateId: params.get('templateId'), withIds: params.get('with') },
      hasMinRole(role, 'admin') && !!billing && hasMinRole(billing, 'admin')) };
  }, undefined, undefined, true);
}
