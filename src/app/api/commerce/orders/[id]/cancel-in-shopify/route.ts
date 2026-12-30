// POST /api/commerce/orders/[id]/cancel-in-shopify { notify_customer? } — asks Shopify to cancel an unpaid Shopify order
//   that is marked as a possible duplicate (admin of the shop area; B02 329 c, off by default: then 404). Shopify emails
//   the customer only with notify_customer: true. 200 { outcome: 'requested' | 'unclear' }: the order itself changes only
//   when Shopify's webhook says so. 409 { code } when it was not cancelled (paid, shipped, already cancelled, no longer a
//   duplicate, edited, items without a SKU, an online payment under way, no permission, a request already open for it or its duplicates ...), 502 shopify_unreachable. CSRF is enforced by the proxy.

import { NextResponse } from 'next/server';

import { requestShopifyCancel, ShopifyCancelError } from '@/lib/integrations/shopify/order-cancel';
import { jsonBody, lifecycleErrorResponse, NO_STORE, staffContext, writeLimit } from '../../_lib/http';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const ctx = await staffContext('admin');
    const limited = await writeLimit(ctx);
    if (limited) return limited;
    const body = await jsonBody(request);
    const outcome = await requestShopifyCancel(ctx, id, { notifyCustomer: body.notify_customer === true });
    return NextResponse.json({ outcome }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ShopifyCancelError) return NextResponse.json({ error: 'Not cancelled', code: error.code }, { status: error.status, headers: NO_STORE });
    return lifecycleErrorResponse(error);
  }
}
