// v2.4-e2, only while LINK_PAGE_V2_ENABLED is on (404 otherwise):
// GET /api/commerce/link-page/grid: the link page's Instagram grid and web form block (agents and above). 200 { grid } with
//   enabled, instagramAccountId, webFormId, accounts [{ id, username }], forms [{ id, name }] | null (web forms off), tiles
//   [{ mediaId, previewUrl, permalink, takenAt, targetKey }], refreshedAt, errorCode, choices { links, products }.
// PUT /api/commerce/link-page/grid { enabled, instagram_account_id: uuid | null, web_form_id?: uuid | null,
//   targets: { <mediaId>: 'l-…' | 'p-…' | null } (at most 12) }: save them (admins). A target must be a current link of the
//   page or a published product: 400 { code: 'invalid', field: 'targets.<mediaId>' }. Another workspace's or a disconnected
//   account is 404. With the grid on, one refresh is queued before the answer.
import { NextResponse } from 'next/server';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { getLinkPageGrid, parseLinkPageGrid, saveLinkPageGrid } from '@/lib/commerce/link-page-grid';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';

const requireOn = () => { if (!linkPageV2Enabled()) throw new StoreError('not_found'); };

export async function GET() {
  try {
    requireOn();
    return NextResponse.json({ grid: await getLinkPageGrid(await readerOf()) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    requireOn();
    const caller = await writerOf('link-page-grid');
    if ('response' in caller) return caller.response;
    return NextResponse.json({ grid: await saveLinkPageGrid(caller.staff, parseLinkPageGrid(await readBody(request))) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
