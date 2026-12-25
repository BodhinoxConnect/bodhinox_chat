// PUT /api/broadcasts/[id]/labels { labels: string[] } (v3.1-c): replace a campaign's labels (at most 10; 50 different
// ones in the workspace). Agents and above with campaigns.send. 200 { labels }; 400 invalid_labels; 404; 409 label_limit.
// 404 while CAMPAIGN_ORGANISE_ENABLED is off. src/proxy.ts checks the origin and CSRF header, as for every /api write.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { ORGANISE_WRITE_LIMIT, organiseErrorResponse, parseLabels, setBroadcastLabels } from '@/lib/broadcasts/organise';
import { campaignOrganiseEnabled } from '@/lib/broadcasts/organise-flag';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { isUuid } from '@/lib/inbox/labels';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!campaignOrganiseEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'campaigns.send');
    const limit = await checkRateLimit(`broadcasts:organise:${ctx.userId}`, ORGANISE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Broadcast unavailable' }, { status: 404, headers });
    const names = parseLabels(await readBoundedJson(request, 8192));
    return NextResponse.json({ labels: await setBroadcastLabels(tenantOf(ctx), id, names) }, { headers });
  } catch (error) {
    return organiseErrorResponse(error);
  }
}
