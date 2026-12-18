// POST /api/public/store/<handle>/link-signup  { email, name?, phone?, consent: true, website? }
// v2.4-e1: the link-in-bio page's sign-up form. Saves an unverified lead to link_page_signups only (never a contact, a tag or
// an opt-in) and answers 200 { ok: true } whether or not the address was already known. A filled `website` (the honeypot)
// gets the same answer and writes nothing.
// Errors, code only: 400 invalid (with field) | consent_required, 403 origin, 404 (LINK_PAGE_V2_ENABLED off, no such shop,
// a hidden or locked shop, or no sign-up block on the page), 429.
// With the switch off this path answers 404 before any database call.

import { submitLinkPageSignup } from '@/lib/commerce/link-page-signup';
import { shopPost, type HandleParams } from '../../_lib/shop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request, context: HandleParams) {
  return shopPost(request, context, 'link-signup', (handle, body, ip) => submitLinkPageSignup(handle, body, ip));
}
