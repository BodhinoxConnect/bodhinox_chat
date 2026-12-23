// GET /api/broadcasts/organise?ids=<uuid>,<uuid>…&label=<name> (v3.1-c): the workspace's campaign labels, the labels of
// the asked campaigns (at most 50) and, with `label`, the ids of the campaigns carrying it (newest 1,000).
//   Any member. 200 { labels, by_campaign, ids?, capped? }; 400 invalid_ids or invalid_labels.
//   404 while CAMPAIGN_ORGANISE_ENABLED is off, which is how the pages know to show nothing new.
// Read only; src/proxy.ts checks the origin and CSRF header of every /api write.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { MAX_SALES_CAMPAIGNS } from '@/lib/broadcasts/attribution';
import { campaignIdsWithLabel, listCampaignLabels, OrganiseError, organiseErrorResponse } from '@/lib/broadcasts/organise';
import { campaignOrganiseEnabled } from '@/lib/broadcasts/organise-flag';
import { isUuid, parseLabelName } from '@/lib/inbox/labels';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!campaignOrganiseEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('viewer');
    const params = new URL(request.url).searchParams;
    const ids = (params.get('ids') ?? '').split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
    if (ids.length > MAX_SALES_CAMPAIGNS || !ids.every(isUuid))
      return NextResponse.json({ error: 'invalid_ids' }, { status: 400, headers });
    const asked = params.get('label');
    const label = asked === null ? null : parseLabelName(asked);
    if (asked !== null && !label) throw new OrganiseError('invalid_labels', 400);
    const labels = await listCampaignLabels(tenantOf(ctx), ids);
    return NextResponse.json({ ...labels, ...(label ? await campaignIdsWithLabel(tenantOf(ctx), label) : {}) }, { headers });
  } catch (error) {
    return organiseErrorResponse(error);
  }
}
