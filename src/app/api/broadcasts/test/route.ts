// POST /api/broadcasts/test { templateId, phones (≤3), variables, headerMediaUrl? }
// — send the campaign's template to up to 3 numbers before launch (agent+, rate limited).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requireCustomFeature } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { sendCampaignTest } from '@/lib/broadcasts/test-send';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignTemplateRefusal } from '@/lib/whatsapp/template-team-gate-http';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    await requireCustomFeature(ctx, 'campaigns.send');
    const limit = await checkRateLimit(`campaignTest:${ctx.userId}`, RATE_LIMITS.campaignTest);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await request.json().catch(() => null);
    // v3.1-d: a template limited to other teams, or being deleted, sends no test.
    const refused = await campaignTemplateRefusal(tenantOf(ctx), body);
    if (refused) return refused;
    const results = await sendCampaignTest(tenantOf(ctx), body);
    return NextResponse.json({ results });
  } catch (error) {
    return toErrorResponse(error);
  }
}
