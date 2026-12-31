// GET /api/meta-ads/leads?formId&adId&from&to&cursor — any member: one page of
// the workspace's Meta leads, newest first. Phone answers are masked for
// members whose numbers are masked. 503 while Meta ads are not enabled.
import { NextResponse } from 'next/server';
import { getCurrentAccount } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { listLeads, parseLeadsFilter } from '@/lib/meta-ads/leads';
import { leadDealsOf, leadsErrorResponse, NO_STORE, notEnabledResponse } from '@/lib/meta-ads/leads-http';

export const runtime = 'nodejs';

// &stage= (a pipeline stage id, or 'none' for contacts without a deal) and each lead's deal: only while
// AD_LEAD_DEALS_ENABLED is on and for members with access to the area Deals.
export async function GET(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const ctx = await getCurrentAccount();
    const params = new URL(request.url).searchParams;
    const filter = { ...parseLeadsFilter(params), deals: leadDealsOf(ctx, params) };
    return NextResponse.json(await listLeads(tenantOf(ctx), filter), { headers: NO_STORE });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
