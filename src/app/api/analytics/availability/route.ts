// GET /api/analytics/availability?preset=&from=&to=[&member=<userId>]
// How long each member had Bodhinox open, and was set to Away or Busy (backlog 315, behind TEAM_REPORTS_ENABLED; 404 while it is off,
// before the session is read). Without `member`: a row per person; with it: that person's days. Viewer and above in Reports: owners and
// admins see everybody, others only themselves (404 for anybody else). Needs the advanced_reports plan feature, like Team. The page's
// channel filters do not apply. `canManage`: may turn recording on or off (never a custom role). Names, times and durations only.
import { NextResponse } from 'next/server';

import { availabilityReport } from '@/lib/analytics/availability';
import { analyticsReport } from '@/lib/analytics/http';
import { teamReportsEnabled } from '@/lib/analytics/team-reports-config';
import { areaRole } from '@/lib/auth/custom-roles';
import { AuthError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';

export async function GET(request: Request) {
  if (!teamReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, userId, role, customRole, range, params }) => {
    const availability = await availabilityReport(tx, { accountId, userId, role, range, member: params.get('member') });
    if (!availability) throw new AuthError('Not found', 404, 'not_found');
    return { availability: { ...availability, canManage: hasMinRole(areaRole({ role, customRole }, 'own') ?? 'viewer', 'admin') } };
  }, 'advanced_reports');
}
