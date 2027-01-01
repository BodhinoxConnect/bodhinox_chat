// GET /api/meta-ads/referrals/people?adId&from&to&cursor — any member: one page
// of the people who came from click-to-WhatsApp ads, latest click first:
// { people, nextCursor }. Not flag-gated: referral capture is always on and
// this makes no Meta call. While AD_LEAD_DEALS_ENABLED is on, and for members with
// access to the area Deals: also &stage= (a pipeline stage id, or 'none') and each person's deal.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { listChatLeads } from '@/lib/meta-ads/chat-leads';
import { actorOf } from '@/lib/meta-ads/http';
import { parseLeadsFilter } from '@/lib/meta-ads/leads';
import { leadDealsOf, leadsErrorResponse, NO_STORE } from '@/lib/meta-ads/leads-http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const params = new URL(request.url).searchParams;
    const filter = { ...parseLeadsFilter(params), deals: leadDealsOf(session, params) };
    return NextResponse.json(await listChatLeads(actorOf(session), filter), { headers: NO_STORE });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
