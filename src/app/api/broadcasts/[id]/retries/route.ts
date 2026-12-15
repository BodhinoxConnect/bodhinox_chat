// GET /api/broadcasts/[id]/retries — any member. The campaign's automatic-retry summary (Batch D):
// 200 { retried, recovered } = recipients Meta rate-limited at least once, and how many of them were
// sent in the end; 404 for a campaign outside the caller's workspace. Read-only (withTenant + account_id filter).

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { campaignRetrySummary } from '@/lib/whatsapp/send-retry-log';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers: NO_STORE });
    const summary = await campaignRetrySummary(tenantOf(ctx), id);
    if (!summary) return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers: NO_STORE });
    return NextResponse.json(summary, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
