// The abandoned cart series (v1.4-a, behind CART_REMINDER_SERIES_ENABLED): up to 3 reminders, each with its own template and an
// optional single-use code.
// GET: agents and above. 200 { enabled, first_delay_minutes, steps, stats }; with the switch off { enabled: false } and nulls.
// PUT { steps: [...] | null } (admins; null = back to one reminder). 200 the same shape; 400 { code: 'invalid', field, reason? };
//   404 { code: 'not_found' } with the switch off; 429 over the write limit.

import { NextResponse } from 'next/server';
import { cartReminderSeriesEnabled } from '@/lib/commerce/cart-series-config';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { getCartSeries, parseCartSeries, saveCartSeries } from '@/lib/commerce/marketing-settings';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    return NextResponse.json(await getCartSeries(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    if (!cartReminderSeriesEnabled()) throw new StoreError('not_found');
    const caller = await writerOf('cart-series');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await saveCartSeries(caller.staff, parseCartSeries(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
