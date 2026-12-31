// GET /api/contacts/[id]/summary (any member) — the chat side panel's Orders,
// Payments and Deals blocks: the newest few of each with their counts, from one
// tenant-scoped statement (src/lib/contacts/commerce-summary.ts). Orders and
// payments are null for a viewer, deals for a member without the area Deals. Another workspace's contact is 404.
// While CONTACT_TOOLS_ENABLED is on, `activity` holds the contact's activity details, or null when they could not be counted.
import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { UUID_RE } from '@/lib/contacts/profile';
import { contactActivityStats } from '@/lib/contacts/activity-stats';
import { contactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { contactToolsEnabled } from '@/lib/contacts/tools-flag';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    // contactActivityStats never throws, and its zeros for an unknown contact go nowhere: that is still a 404.
    const [summary, activity] = await Promise.all([
      contactCommerceSummary(tenantOf(ctx), id, areaRole(ctx, 'deals') !== null),
      contactToolsEnabled() ? contactActivityStats(tenantOf(ctx), id) : undefined,
    ]);
    if (!summary) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    return NextResponse.json(activity === undefined ? summary : { ...summary, activity }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
