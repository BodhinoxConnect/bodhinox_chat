// ============================================================
// /api/segments — saved audience segments (lib/audience/segments).
//   GET  — list (any member); `rfm_ready: true` beside it while the best-customer groups (v1.4-i)
//          are on and calculated, for agents and above. No such key otherwise.
//          `audience_tools: true` the same way while AUDIENCE_TOOLS_ENABLED (v3.1-b) is on.
//   POST — create { name, filter } (agent+; RLS enforces it too)
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { createSegment, listSegments } from '@/lib/audience/segments';
import { audienceToolsEnabled } from '@/lib/audience/tools-flag';
import { rfmReady } from '@/lib/commerce/rfm';
import { rfmSegmentsEnabled } from '@/lib/commerce/rfm-config';
import { withTenant } from '@/lib/db/tenant';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const tenant = tenantOf(ctx);
    const segments = await listSegments(tenant);
    const tools = audienceToolsEnabled() && hasMinRole(ctx.role, 'agent');
    const ready = rfmSegmentsEnabled() && hasMinRole(ctx.role, 'agent') && await withTenant(tenant, (tx) => rfmReady(tx, tenant.accountId));
    return NextResponse.json({ segments, ...(ready && { rfm_ready: true }), ...(tools && { audience_tools: true }) });
  } catch (err) {
    return audienceError(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const segment = await createSegment(tenantOf(ctx), await request.json().catch(() => null));
    return NextResponse.json({ segment }, { status: 201 });
  } catch (err) {
    return audienceError(err);
  }
}
