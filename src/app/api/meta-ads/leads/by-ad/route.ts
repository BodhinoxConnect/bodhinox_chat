// GET /api/meta-ads/leads/by-ad?formId&from&to — any member: how many leads each ad brought, most first.
// 404 while AD_LEAD_FOLLOWUP_ENABLED is off, 503 while Meta ads are not enabled.
import { NextResponse } from 'next/server';
import { getCurrentAccount } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { adLeadFollowupEnabled } from '@/lib/meta-ads/lead-followup-flag';
import { listLeadsByAd, parseLeadsFilter } from '@/lib/meta-ads/leads';
import { leadsErrorResponse, NO_STORE, notEnabledResponse } from '@/lib/meta-ads/leads-http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!adLeadFollowupEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    if (!metaAdsConfig()) return notEnabledResponse();
    const ctx = await getCurrentAccount();
    const filter = parseLeadsFilter(new URL(request.url).searchParams);
    return NextResponse.json({ ads: await listLeadsByAd(tenantOf(ctx), filter) }, { headers: NO_STORE });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
