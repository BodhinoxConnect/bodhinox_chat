// GET /api/broadcasts/[id]/button-clicks (backlog 313 b): any member who sees campaigns. Clicks per button of a campaign, and the
// kinds of device and countries of its link clicks (lib/broadcasts/button-clicks). 404 while CLICK_DETAILS_ENABLED is off, for a
// campaign of another workspace and for one on a number the member may not use; refused when the plan has no click tracking. Read only.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { buttonClicks } from '@/lib/broadcasts/button-clicks';
import { clickDetailsEnabled } from '@/lib/broadcasts/click-places';
import { isUuid } from '@/lib/inbox/labels';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    const clicks = clickDetailsEnabled() && isUuid(id) ? await buttonClicks(tenantOf(ctx), id) : null;
    if (!clicks) return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers });
    return NextResponse.json(clicks, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
