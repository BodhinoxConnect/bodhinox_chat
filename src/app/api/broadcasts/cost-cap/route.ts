// /api/broadcasts/cost-cap (ie-e): the workspace's estimated campaign spend this month and its monthly limit.
//   GET agents and above; 404 while CAMPAIGN_COST_CAP_ENABLED is off, which is how the pages know to show nothing new.
//   PUT { monthlyCapMinor: paise | null } admins and owners.
// Amounts and counts only. The mutation origin and CSRF header are checked by src/proxy.ts, as for every /api write.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { COST_CAP_LIMITS, readWorkspaceCost, saveMonthlyCap } from '@/lib/broadcasts/cost-cap';
import { campaignCostCapEnabled } from '@/lib/broadcasts/cost-cap-flag';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

const bodySchema = z.object({ monthlyCapMinor: z.number().int().min(COST_CAP_LIMITS.minMinor).max(COST_CAP_LIMITS.maxMinor).nullable() }).strict();

export async function GET() {
  if (!campaignCostCapEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const cost = await withTenant(tenantOf(ctx), (tx) => readWorkspaceCost(tx, ctx.accountId));
    return NextResponse.json({ ...cost, limits: COST_CAP_LIMITS }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!campaignCostCapEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`costCap:${ctx.userId}`, { limit: 20, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await readBoundedJson(request, 1024));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid cost limit' }, { status: 400, headers });
    const cost = await withTenant(tenantOf(ctx), async (tx) => {
      await saveMonthlyCap(tx, tenantOf(ctx), parsed.data.monthlyCapMinor);
      return readWorkspaceCost(tx, ctx.accountId);
    });
    return NextResponse.json({ ...cost, limits: COST_CAP_LIMITS }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
