// /api/broadcasts/[id]/archive (v3.1-c): POST puts a campaign in the archive of the Broadcasts list, DELETE takes it out.
// Agents and above with campaigns.send. Nothing is stopped, sent or deleted. Both are idempotent.
//   200 { success, archived }; 404; POST also 409 campaign_live (scheduled, sending or paused) or needs_review
//   (recipients held back or with an unknown send outcome).
// 404 while CAMPAIGN_ORGANISE_ENABLED is off. src/proxy.ts checks the origin and CSRF header, as for every /api write.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { archiveBroadcast, ORGANISE_WRITE_LIMIT, organiseErrorResponse, unarchiveBroadcast } from '@/lib/broadcasts/organise';
import { campaignOrganiseEnabled } from '@/lib/broadcasts/organise-flag';
import { isUuid } from '@/lib/inbox/labels';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
type Params = { params: Promise<{ id: string }> };

async function change({ params }: Params, archived: boolean) {
  if (!campaignOrganiseEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'campaigns.send');
    const limit = await checkRateLimit(`broadcasts:organise:${ctx.userId}`, ORGANISE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Broadcast unavailable' }, { status: 404, headers });
    await (archived ? archiveBroadcast : unarchiveBroadcast)(tenantOf(ctx), id);
    return NextResponse.json({ success: true, archived }, { headers });
  } catch (error) {
    return organiseErrorResponse(error);
  }
}

export const POST = (_request: Request, context: Params) => change(context, true);
export const DELETE = (_request: Request, context: Params) => change(context, false);
