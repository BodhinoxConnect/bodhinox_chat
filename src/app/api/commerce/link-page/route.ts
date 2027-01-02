// GET /api/commerce/link-page: the link-in-bio page settings and the products it can feature (agents and above). 200 { page }.
// PUT /api/commerce/link-page { enabled, bio, links: [{ label, url }], featured_product_ids }: save them (admins). Links are plain http(s)
//   URLs, at most 12; at most 6 featured products. 400 { code: 'invalid', field }.
// v2.4-e1, only while LINK_PAGE_V2_ENABLED is on: GET adds max_links; PUT takes up to 100 links. More than 12 needs the plan key
//   link_page_plus (402 plan_limit otherwise). Without it a save keeps the stored links after the 12th.
// fix-h, same switch: GET adds handle (null until the workspace has an address), handle_suggestion, shop_published and
//   standalone_allowed. PUT takes an optional handle, claimed once by a workspace without an address, only with enabled true and a
//   plan with link_page (ignored otherwise): 400 invalid_handle (malformed, or missing then), 409 handle_taken, 400 invalid (field handle) for another address than the one it has. A save also
//   makes the page public without a published shop while enabled is true.
// Backlog 307: GET adds image, image_url (for the dashboard), seo_title and seo_description. PUT takes image ('media:<id>' of a library
//   picture of this workspace, or an https address), seo_title (70) and seo_description (160): null or '' clears, a missing field keeps
//   its value. 400 invalid with the field.
// Backlog 302, only while LINK_PAGE_GALLERY_ENABLED is on: GET adds gallery: [{ id, alt, kind, filename, url (for the dashboard) }]. PUT takes
//   gallery: [{ id, alt }], the whole list in its order: up to 24 PNG, JPEG, WebP, GIF or MP4 files of this workspace's media library, 6 of
//   them videos, alt up to 120 characters; a missing field keeps the gallery. 400 invalid with the field (gallery, gallery.<n>.id, .alt).
// Backlog 297, only while PAGE_DESIGN_ENABLED is on: GET adds design: { buttons, video: { id, filename, bytes } | null, phones }. PUT takes design:
//   { buttons: 'filled'|'soft'|'shadow'|'hard'|null, video: id of an MP4 of this workspace's library | null,
//   phones: true when the video also plays on phones }; without design all three stay, without phones it is off on phones.
//   400 invalid with the field (design.buttons, design.video, design.phones).

import { NextResponse } from 'next/server';
import { getLinkPage, saveLinkPage } from '@/lib/commerce/link-page';
import { linkPageGalleryEnabled, linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { LINK_PAGE_LIMITS, parseLinkPage } from '@/lib/commerce/link-page-rules';
import { pageDesignEnabled } from '@/lib/commerce/page-design-config';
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
    const input = parseLinkPage(await readBody(request), { maxLinks: v2 ? LINK_PAGE_LIMITS.linksPlus : LINK_PAGE_LIMITS.links, handle: v2, gallery: linkPageGalleryEnabled(), design: pageDesignEnabled() });
    return NextResponse.json({ page: await saveLinkPage(caller.staff, input) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
