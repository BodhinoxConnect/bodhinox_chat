// GET /api/whatsapp/forms/[id]/report?preset=|from=&to= (backlog 180): how one form did in a period of at most 90 days, in the
// workspace's time zone (lib/whatsapp/forms/report). Any member who sees forms; counts only. `segments: true` when the member may
// make a segment of those who did or did not complete it: agents and above in Contacts who see every chat, because a segment covers
// the whole workspace. 404 while FORM_REPORTS_ENABLED is off (before the session is read) and for a form of another workspace.
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { AnalyticsRangeError } from '@/lib/analytics/range';
import { areaRole } from '@/lib/auth/custom-roles';
import { AuthError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { isUuid } from '@/lib/inbox/labels';
import { formReport } from '@/lib/whatsapp/forms/report';
import { formReportsEnabled } from '@/lib/whatsapp/forms/reports-flag';

export const runtime = 'nodejs';

const MAX_DAYS = 90;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!formReportsEnabled() || !isUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, role, customRole }) => {
    if (range.days > MAX_DAYS) throw new AnalyticsRangeError('Range is too long', 'range_too_long', { maxDays: MAX_DAYS });
    const report = await formReport(tx, accountId, id, range);
    if (!report) throw new AuthError('Form unavailable', 404, 'not_found');
    const contacts = areaRole({ role, customRole }, 'contacts');
    return { ...report, segments: !report.limited && !!contacts && hasMinRole(contacts, 'agent') };
  }, undefined, undefined, true);
}
