// GET /api/inbox/routing-rules (admins and owners) — rules in evaluation order:
//   200 { rules: RoutingRule[], routing_v2_available } (v3.0-d: ROUTING_V2_ENABLED, whether
//   conditions.contact_fields is accepted; while it is off a write with it is 400 invalid_conditions),
//   lead_condition_available (v3.4-a: the same for conditions.lead_temperature, with AI_HOT_LEADS_ENABLED on too) and, only while that is
//   true, lead_assessment_on: false says that no chat gets a lead score now (assessment off, no AI key, limits used up).
// POST /api/inbox/routing-rules (admins and owners) — { name, enabled?, conditions,
//   assign_to, reassign_after_minutes? }; added last. 201 { rule }; 400 { error, code };
//   409 { code: 'limit' } at MAX_ROUTING_RULES.
// A member whose phone numbers are masked (a custom role) reads phone conditions masked, in every answer of these routes, and
//   gets 403 { code: 'conditions_masked' } for setting or changing one; what they read may be sent back unchanged.

import { NextResponse } from 'next/server';

import { isAiFeatureAvailable } from '@/lib/ai/settings';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { createRoutingRule, leadRoutingEnabled, listRoutingRules, parseRoutingRuleInput, routingV2Enabled } from '@/lib/inbox/routing';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { noStore, routingError } from '@/lib/inbox/routing-http';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const lead = leadRoutingEnabled();
    return NextResponse.json({
      rules: await listRoutingRules(tenantOf(ctx)), routing_v2_available: routingV2Enabled(), lead_condition_available: lead,
      ...(lead ? { lead_assessment_on: (await withTenant(tenantOf(ctx), (tx) => isAiFeatureAvailable(tx, ctx, 'assess'))).ok } : {}),
    }, { headers: noStore });
  } catch (error) {
    return routingError(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`routingRules:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseRoutingRuleInput(await request.json().catch(() => null));
    return NextResponse.json({ rule: await createRoutingRule(tenantOf(ctx), input) }, { status: 201, headers: noStore });
  } catch (error) {
    return routingError(error);
  }
}
