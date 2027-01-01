// GET /api/broadcasts/[id]/held: any member. Messages of the campaign Meta holds to check the reactions (backlog 70 b):
// 200 { count, since }; 404 for a campaign outside the caller's workspace or channel access, and while CAMPAIGN_HELD_ENABLED is off.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { campaignHeldEnabled, heldSummary } from '@/lib/broadcasts/held-messages';
import { isUuid } from '@/lib/inbox/labels';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    const held = campaignHeldEnabled() && isUuid(id) ? await heldSummary(tenantOf(ctx), id) : null;
    if (!held) return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers });
    return NextResponse.json(held, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
