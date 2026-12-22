// POST /api/commerce/shop/products/bulk-edit { ids: uuid[1..100], price?, compare_at?, tags_add?, tags_remove?, preview: boolean }
//   Price, compare-at price and tags of the chosen products of the caller's account (admins), previewed or saved in one
//   transaction. 200 { products, variants, skipped, lines }; 400 invalid (field); 409 store_not_configured.
export const runtime = 'nodejs';

import { bulkEditProducts } from '@/lib/commerce/catalogue/bulk-edit';
import { catalogueErrorResponse, inTenant, json, mutationLimit, readJson, staffCaller } from '../../_lib/http';

export async function POST(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json(await inTenant(caller, (tx) => bulkEditProducts(tx, caller.accountId, caller.userId, body)));
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}
