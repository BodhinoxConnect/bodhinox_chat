// GET /api/broadcasts/[id]/fallback: any member. The backup SMS of a campaign (v2.3-d): { fallback: { rule, max }, marketing, counts: { waiting,
// sent, delivered, failed, needs_review, not_sent }, email_counts (v2.3-e): the same without delivered, null without an email part }. `fallback` has the shape a create takes, for a copy. 404 for a campaign without one and
// for one outside the caller's workspace. Read-only (withTenant + account_id filter); no contact, value or number of a person.
import { NextResponse } from 'next/server';

import { campaignUsable } from '@/lib/analytics/usable-channels';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { campaignFallbackView } from '@/lib/broadcasts/campaign-fallback';
import { withTenant } from '@/lib/db/tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    const view = UUID.test(id) ? await withTenant(tenantOf(ctx), async (tx) => (await campaignUsable(tx, ctx.accountId, id)) ? campaignFallbackView(tx, ctx.accountId, id) : null) : null;
    if (!view) return NextResponse.json({ error: 'No backup SMS for this campaign' }, { status: 404, headers: NO_STORE });
    return NextResponse.json(view, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
