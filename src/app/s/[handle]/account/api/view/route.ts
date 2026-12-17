// POST /s/<handle>/account/api/view  { productId, cart? } or { cart: true }  (v1.4-b, behind BROWSE_REMINDER_ENABLED)
// A signed-in buyer looked at a product; `cart` true = their browser cart has something in it;
// without a product it only marks the views already kept. The contact comes only from the
// account cookie. 200 { ok: true } (also for a visitor who is not signed in or a store without browse reminders: nothing is kept);
// 404 { code: 'not_found' } with the switch off, for a hidden shop or a product it does not sell; 400 invalid; 403 wrong
// Origin; 429 too_many.

import { notFound } from '@/app/api/public/shop/_lib/public';
import { recordProductViewTx } from '@/lib/commerce/browse-reminder';
import { browseReminderEnabled } from '@/lib/commerce/browse-reminder-config';
import { readAsCustomer } from '@/lib/commerce/shop-customer';
import { customerPost, type HandleParams } from '../_lib/customer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: HandleParams) {
  if (!browseReminderEnabled()) return notFound();
  return customerPost(request, context, 'view', async (handle, body, token) => {
    const result = await readAsCustomer(handle, token, (tx, customer) => recordProductViewTx(tx, customer, { productId: body.productId, cart: body.cart }));
    return result && { ok: true };
  }, 'view');
}
