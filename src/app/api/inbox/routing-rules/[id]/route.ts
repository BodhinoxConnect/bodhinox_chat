// PUT /api/inbox/routing-rules/{id} (admins and owners) — replaces a rule's name,
//   enabled, conditions, assign_to and reassign_after_minutes (position is kept).
//   While ROUTING_V2_ENABLED is off, contact conditions are taken only as the rule already has them. The condition on the
//   lead temperature (v3.4-a) the same, while that or AI_HOT_LEADS_ENABLED is off.
//   To take the lead condition off send lead_temperature: null; a stored one that is only left out is 400 invalid_conditions.
//   200 { rule }; 400 { error, code }; 403 { code: 'conditions_masked' } (see ../route.ts); 404 { code: 'not_found' } (also another workspace's id).
// DELETE /api/inbox/routing-rules/{id} (admins and owners) — 200 { ok: true }; 404.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { deleteRoutingRule, parseRoutingRuleInput, updateRoutingRule } from '@/lib/inbox/routing';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { noStore, routingError } from '@/lib/inbox/routing-http';

type Context = { params: Promise<{ id: string }> };

export async function PUT(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`routingRules:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseRoutingRuleInput(await request.json().catch(() => null), true);
    return NextResponse.json({ rule: await updateRoutingRule(tenantOf(ctx), id, input) }, { headers: noStore });
  } catch (error) {
    return routingError(error);
  }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`routingRules:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    await deleteRoutingRule(tenantOf(ctx), id);
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return routingError(error);
  }
}
