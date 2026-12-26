// POST /api/broadcasts/api-campaigns { name, templateId, whatsappConfigId? } — create an API
// campaign (agent+). whatsappConfigId must be one of the workspace's numbers; default when omitted.
// 403/409 for a template limited to other teams or being deleted (v3.1-d).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requireCustomFeature } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { createApiCampaign } from '@/lib/broadcasts/api-campaign';
import { campaignTemplateRefusal } from '@/lib/whatsapp/template-team-gate-http';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    await requireCustomFeature(ctx, 'campaigns.send');
    const body: unknown = await request.json().catch(() => null);
    const refused = await campaignTemplateRefusal(tenantOf(ctx), body);
    if (refused) return refused;
    return NextResponse.json(await createApiCampaign(tenantOf(ctx), body), { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
