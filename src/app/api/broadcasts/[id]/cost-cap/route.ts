// /api/broadcasts/[id]/cost-cap (ie-e): one campaign's estimated spend and its cost cap.
//   GET   any member.
//   PATCH { capMinor?: paise | null, allowUnpriced?: true } (at least one; an absent cap is left as it is): agents with campaigns.send; allowUnpriced (send people whose
//         country has no price, uncounted) weakens the workspace's limit, so it needs an admin.
// Never resumes a paused campaign. Amounts and counts only. 404 while CAMPAIGN_COST_CAP_ENABLED is off.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { campaignCostStatus, COST_CAP_LIMITS, setCampaignCostCap } from '@/lib/broadcasts/cost-cap';
import { campaignCostCapEnabled } from '@/lib/broadcasts/cost-cap-flag';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = (error = 'Broadcast unavailable') => NextResponse.json({ error }, { status: 404, headers });
type Params = { params: Promise<{ id: string }> };

const bodySchema = z.object({
  capMinor: z.number().int().min(COST_CAP_LIMITS.minMinor).max(COST_CAP_LIMITS.maxMinor).nullable().optional(),
  allowUnpriced: z.literal(true).optional(),
}).strict().refine((body) => body.capMinor !== undefined || body.allowUnpriced);

export async function GET(_request: Request, { params }: Params) {
  if (!campaignCostCapEnabled()) return notFound('Not found');
  try {
    const ctx = await requireRole('viewer');
    const { id } = await params;
    const status = UUID.test(id) ? await campaignCostStatus(tenantOf(ctx), id) : null;
    return status ? NextResponse.json(status, { headers }) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  if (!campaignCostCapEnabled()) return notFound('Not found');
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'campaigns.send');
    const limit = await checkRateLimit(`costCap:${ctx.userId}`, { limit: 20, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!UUID.test(id)) return notFound();
    const parsed = bodySchema.safeParse(await readBoundedJson(request, 1024));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid cost cap' }, { status: 400, headers });
    if (parsed.data.allowUnpriced && !hasMinRole(ctx.role, 'admin'))
      throw new ForbiddenError('Only an admin can allow sending to people without a message price');
    await setCampaignCostCap(tenantOf(ctx), id, parsed.data);
    const status = await campaignCostStatus(tenantOf(ctx), id);
    return status ? NextResponse.json(status, { headers }) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}
