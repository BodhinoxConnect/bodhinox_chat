// POST /api/meta-ads/leads/deal { contactId, pipelineId, stageId, assignedTo? } — agents and above in the area Deals: makes a
// deal for the contact of a lead (from a form or from a chat ad). assignedTo is a profile id. 201 { created: true, deal }, or
// 200 { created: false, deal } when the contact already has an open deal. 404 while AD_LEAD_DEALS_ENABLED is off, and for a
// contact that is not a lead here, 402 when the plan has no Meta ads (docs/billing-limits.md). Not gated on
// META_ADS_ENABLED, like the list of people from chats. No Meta call.
// Origin/CSRF is checked by src/proxy.ts for cookie-bearing mutations.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireRole } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { getT } from '@/lib/i18n/translate';
import { adLeadDealsEnabled } from '@/lib/meta-ads/config';
import { requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { createLeadDeal } from '@/lib/meta-ads/lead-deals';
import { LeadsInputError } from '@/lib/meta-ads/leads';
import { leadsErrorResponse, NO_STORE } from '@/lib/meta-ads/leads-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const Body = z.object({ contactId: z.uuid(), pipelineId: z.uuid(), stageId: z.uuid(), assignedTo: z.uuid().nullish() }).strict();

export async function POST(request: Request) {
  try {
    const notFound = () => NextResponse.json({ error: 'not_found', message: getT('Api.metaAds')('notFound') }, { status: 404, headers: NO_STORE });
    if (!adLeadDealsEnabled()) return notFound();
    // The level of the request is the one of Ads (the list the lead is in); the deal itself belongs to Deals.
    const ctx = await requireRole('viewer');
    requireAreaRole(ctx, 'deals', 'agent');
    await requireMetaAdsPlan(ctx);
    const limit = await checkRateLimit(`metaLeadDeal:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new LeadsInputError('deal');
    const { outcome, deal } = await createLeadDeal({ ...tenantOf(ctx), userId: ctx.userId }, parsed.data);
    if (outcome === 'not_a_lead') return notFound();
    if (outcome === 'stage_invalid' || outcome === 'assignee_invalid') throw new LeadsInputError(outcome);
    return NextResponse.json({ created: outcome === 'created', deal }, { status: outcome === 'created' ? 201 : 200, headers: NO_STORE });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
