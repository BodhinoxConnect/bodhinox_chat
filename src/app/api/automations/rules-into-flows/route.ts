import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { rulesIntoFlowsEnabled } from '@/lib/flows/contact-event-start';

/**
 * GET /api/automations/rules-into-flows — V1 P3 row 10b. Whether the Rules tab
 * shows: { enabled, has_rules }. While AUTOMATION_RULES_INTO_FLOWS_ENABLED is
 * off it answers { enabled: false } without a query (the tab shows as before).
 * Any member may read it (viewers see the banner); only the caller's workspace
 * is counted, and only whether a live rule exists, never what it holds.
 */
export async function GET() {
  if (!rulesIntoFlowsEnabled()) return NextResponse.json({ enabled: false, has_rules: null });
  try {
    const caller = await requireRole('viewer');
    const rule = await withTenant(tenantOf(caller), (tx) =>
      tx.automations.findFirst({ where: { account_id: caller.accountId }, select: { id: true } }));
    return NextResponse.json({ enabled: true, has_rules: rule !== null });
  } catch (err) {
    return toErrorResponse(err);
  }
}
