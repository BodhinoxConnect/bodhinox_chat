// POST /s/<handle>/account/api/saved  { action: 'remove', variantId }
// Takes one variant out of the signed-in buyer's own wish list in this shop (what checkout moved there from their browser).
// The contact comes only from the account cookie. 200 { ok: true }, also when it was not in the list; 401 signed_out; 400 invalid.

import { withCustomer } from '@/lib/commerce/shop-customer';
import { StoreError } from '@/lib/commerce/store-settings';
import { removeFromWishlistTx } from '@/lib/commerce/wishlist';
import { customerPost, type HandleParams } from '../_lib/customer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request, context: HandleParams) {
  return customerPost(request, context, 'saved', (handle, body, token) => {
    if (body.action !== 'remove') throw new StoreError('invalid', { field: 'action' });
    return withCustomer(handle, token, async (tx, customer) => {
      await removeFromWishlistTx(tx, customer.accountId, customer.contactId, String(body.variantId));
      return { ok: true };
    }, { mutate: true });
  });
}
