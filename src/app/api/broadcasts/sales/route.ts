// GET /api/broadcasts/sales?ids=<uuid>,<uuid>… — the orders and revenue each campaign brought in
// (any member; the attribution rule is in src/lib/broadcasts/attribution.ts). One query for the
// whole visible page of campaigns, under the analytics reports' statement timeout and rate limit (counted
// apart from the reports, so a busy Analytics page never empties the campaign list). Unknown ids, or another workspace's, read as no sales.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { ANALYTICS_RATE_LIMIT } from '@/lib/analytics/http';
import { runAnalytics } from '@/lib/analytics/queries';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { campaignSales, MAX_SALES_CAMPAIGNS } from '@/lib/broadcasts/attribution';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const ids = (new URL(request.url).searchParams.get('ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
    if (!ids.length || ids.length > MAX_SALES_CAMPAIGNS || !ids.every((id) => UUID.test(id))) {
      return NextResponse.json({ error: 'invalid_ids' }, { status: 400 });
    }
    const limit = await checkRateLimit(`campaign-sales:${ctx.userId}`, ANALYTICS_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const sales = await runAnalytics(tenantOf(ctx), (tx) => campaignSales(tx, ctx.accountId, ids.map((id) => id.toLowerCase())));
    return NextResponse.json({ sales }, { headers: { 'Cache-Control': 'private, max-age=60' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
