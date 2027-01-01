// GET /api/broadcasts/[id]/ab-results: any member. Results per version of an A/B campaign (v1.4-l) and its hold-out, if any (v1.4-m).
// 404 while CAMPAIGN_AB_TEST_ENABLED is off, for a campaign outside the caller's workspace or channel access and for one without
// versions. Read-only (withTenant + account_id filter).

import { NextResponse } from 'next/server';

import { campaignUsable } from '@/lib/analytics/usable-channels';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { abResults } from '@/lib/broadcasts/ab-results';
import { abHoldout } from '@/lib/broadcasts/ab-winner';
import { campaignAbTestEnabled } from '@/lib/broadcasts/ab-test-flag';
import { withTenant } from '@/lib/db/tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    const results = campaignAbTestEnabled() && UUID.test(id)
      ? await withTenant(tenantOf(ctx), async (tx) => {
          if (!(await campaignUsable(tx, ctx.accountId, id))) return null;
          const found = await abResults(tx, ctx.accountId, id);
          return found && { ...found, holdout: await abHoldout(tx, ctx.accountId, id) };
        })
      : null;
    if (!results) return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers: NO_STORE });
    return NextResponse.json(results, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
