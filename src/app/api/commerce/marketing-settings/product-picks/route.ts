// The automatic message with a recommended product (backlog 357, behind PRODUCT_PICKS_ENABLED): the workspace's settings.
// GET: agents and above. 200 the PickMessageView; with the switch off { available: false }.
// PUT { enabled, gap_days, template: { name, language } | null } (admins). 200 the same shape; 400 { code: 'invalid', field, reason? };
//   404 { code: 'not_found' } with the switch off; 429 over the write limit.

import { NextResponse } from 'next/server';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { getPickSettings, parsePickSettings, savePickSettings } from '@/lib/commerce/product-pick-message';
import { productPicksEnabled } from '@/lib/commerce/product-picks-config';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    return NextResponse.json(await getPickSettings(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    if (!productPicksEnabled()) throw new StoreError('not_found');
    const caller = await writerOf('product-picks');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await savePickSettings(caller.staff, parsePickSettings(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
