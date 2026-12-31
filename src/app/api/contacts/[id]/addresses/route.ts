// /api/contacts/[id]/addresses — the contact's saved addresses, the same as in the shop (A07, 175). Agents and above in the area Shop.
//   GET  200 { addresses: [{ id, name, phone, line1, line2, city, state, state_code, postal_code, country, instructions }], can_change }.
//        A member with masked numbers gets them masked and can_change false. 120 a minute.
//   POST { name, phone, line1, line2?, city, state?, state_code?, postal_code, country, instructions? } — adds one; 201, the same answer.
//        400 invalid with `field`; 409 address_limit (five); 413 too_large; 403 for a viewer, a masked member and a failed Origin/CSRF
//        check; 429 (60 a minute, together with change and delete).
//   404 not_found for another workspace's contact, and for everything while CONTACT_ADDRESSES_ENABLED is off.
export const runtime = 'nodejs';

import { addContactAddress, listContactAddresses } from '@/lib/commerce/contact-addresses';
import { addressBody, addressRoute } from './_lib';

type Params = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Params) =>
  addressRoute(request, 200, async (ctx) => listContactAddresses(ctx, (await params).id));

export const POST = (request: Request, { params }: Params) =>
  addressRoute(request, 201, async (ctx) => addContactAddress(ctx, (await params).id, await addressBody(request)));
