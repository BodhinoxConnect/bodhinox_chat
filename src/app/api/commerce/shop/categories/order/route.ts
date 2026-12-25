// PUT /api/commerce/shop/categories/order { ids: uuid[] } (admins): the order categories are listed in (send one level's ids). 200 { ok: true }.
export const runtime = 'nodejs';

import { reorderListings } from '@/lib/commerce/catalogue/listing-art';
import { catalogueErrorResponse, inTenant, json, mutationLimit, readJson, staffCaller } from '../../_lib/http';

export async function PUT(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    await inTenant(caller, (tx) => reorderListings(tx, caller.accountId, caller.userId, 'category', body));
    return json({ ok: true });
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}
