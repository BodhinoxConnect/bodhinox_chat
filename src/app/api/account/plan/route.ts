// GET /api/account/plan — the workspace's plan, what it includes and current usage (any member).
// limits.ai_messages is what this month allows: the plan's AI credits plus unspent AI pack credits.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { quartersToCredits } from '@/lib/ai/credits';
import { getEntitlements } from '@/lib/billing/entitlements';
import { aiCreditLimitQuarters, aiCreditState, currentUsage } from '@/lib/billing/usage';
import { withoutSwitchedPlanKeys } from '@/lib/webchat/plan-keys';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const body = await withTenant(tenantOf(ctx), async (tx) => {
      const entitlements = await getEntitlements(tx, ctx.accountId);
      const credits = entitlements.limits.ai_messages;
      const limits = credits === null ? entitlements.limits
        : { ...entitlements.limits, ai_messages: quartersToCredits(aiCreditLimitQuarters(credits, await aiCreditState(tx, ctx.accountId))) };
      // Keys behind a switch that is off are left out (body unchanged from before V1.2), and so are the AI calling limits
      // of a workspace without voice_agent.
      return withoutSwitchedPlanKeys({ ...entitlements, limits, usage: await currentUsage(tx, ctx.accountId) });
    });
    return NextResponse.json(body, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
