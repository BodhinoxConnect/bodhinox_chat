// GET /api/broadcasts/instagram — the saved card and button messages and the flows such a campaign
// can send (backlog 69; agent+ with campaigns.send). 404 while INSTAGRAM_CAMPAIGN_CONTENT_ENABLED is off.
// POST /api/broadcasts/instagram { name, text, audience } — send a free-text Instagram
// campaign now to the audience's contacts whose 24-hour window is open (agent+ with
// campaigns.send). With the switch also { content: { type: 'template'|'flow', id } } instead of the text,
// scheduledAt and clientRequestId. The campaign, its recipients and the dispatch job commit together;
// the worker sends each through its outbound intent (lib/broadcasts/instagram).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { requirePermission } from '@/lib/auth/permissions';
import { createInstagramBroadcast } from '@/lib/broadcasts/instagram';
import { campaignInstagramContentEnabled } from '@/lib/broadcasts/instagram-content-flag';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { instagramCampaignFlows } from '@/lib/flows/member-start';
import { InstagramError } from '@/lib/instagram/errors';
import { listInstagramTemplates } from '@/lib/instagram/message-templates';

export const runtime = 'nodejs';

export async function GET() {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!campaignInstagramContentEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const tenant = tenantOf(await requireRole('agent'));
    await requirePermission(tenant, 'campaigns.send');
    const [templates, flows] = await Promise.all([listInstagramTemplates(tenant),
      withTenant(tenant, (tx) => instagramCampaignFlows(tx, tenant.accountId, null), getWorkerPrisma())]);
    return NextResponse.json({ templates: templates.map(({ id, name, kind, payload }) => ({ id, name, kind, payload })),
      flows: flows.map(({ id, name }) => ({ id, name })) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'campaigns.send');
    const body = await readBoundedJson(request);
    const result = await createInstagramBroadcast(tenantOf(ctx), body);
    return NextResponse.json(result, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof InstagramError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    return toErrorResponse(error);
  }
}
