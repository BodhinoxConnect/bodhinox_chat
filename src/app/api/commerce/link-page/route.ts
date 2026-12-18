// GET /api/commerce/link-page: the link-in-bio page settings and the products it can feature (agents and above). 200 { page }.
// PUT /api/commerce/link-page { enabled, bio, links: [{ label, url }], featured_product_ids }: save them (admins). Links are plain http(s)
//   URLs, at most 12; at most 6 featured products. 400 { code: 'invalid', field }.
// v2.4-e1, only while LINK_PAGE_V2_ENABLED is on: GET adds max_links, signup { available, enabled, title, ask_phone }, signups_30d
//   and the newest signups; PUT takes up to 100 links and an optional signup { enabled, title, ask_phone }. More than 12 links or
//   switching the block on needs the plan key link_page_plus (402 plan_limit otherwise). With the switch off a signup field is
//   ignored and the stored sign-up settings are kept.

import { NextResponse } from 'next/server';
import { getLinkPage, saveLinkPage } from '@/lib/commerce/link-page';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { LINK_PAGE_LIMITS, parseLinkPage } from '@/lib/commerce/link-page-rules';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { storeErrorResponse } from '@/lib/commerce/store-settings';

export async function GET() {
  try {
    return NextResponse.json({ page: await getLinkPage(await readerOf()) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const caller = await writerOf('link-page');
    if ('response' in caller) return caller.response;
    const v2 = linkPageV2Enabled();
    const input = parseLinkPage(await readBody(request), { maxLinks: v2 ? LINK_PAGE_LIMITS.linksPlus : LINK_PAGE_LIMITS.links, signup: v2 });
    return NextResponse.json({ page: await saveLinkPage(caller.staff, input) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
