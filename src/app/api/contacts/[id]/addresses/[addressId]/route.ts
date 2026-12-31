// /api/contacts/[id]/addresses/[addressId] — change (PUT, every field as in POST ../) or delete one saved address of this contact.
//   200 with the fresh list, as GET ../. Another contact's or workspace's address is 404 not_found; the other refusals are those of POST ../.
//   An order that copied the address keeps its copy.
export const runtime = 'nodejs';

import { changeContactAddress, deleteContactAddress } from '@/lib/commerce/contact-addresses';
import { addressBody, addressRoute } from '../_lib';

type Params = { params: Promise<{ id: string; addressId: string }> };

export const PUT = (request: Request, { params }: Params) => addressRoute(request, 200, async (ctx) => {
  const { id, addressId } = await params;
  return changeContactAddress(ctx, id, addressId, await addressBody(request));
});

export const DELETE = (request: Request, { params }: Params) => addressRoute(request, 200, async (ctx) => {
  const { id, addressId } = await params;
  return deleteContactAddress(ctx, id, addressId);
});
