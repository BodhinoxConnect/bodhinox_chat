// Win-back messages and the reorder reminder for store orders (v1.4-j, behind WINBACK_REMINDERS_ENABLED): the workspace's settings.
// GET: agents and above. 200 the WinbackView; with the switch off { available: false }.
// PUT { enabled, after_days, template: { name, language } | null, coupon: { percent_bps, hours } | null, external_reorder_after_days }
//   (admins). 200 the same shape; 400 { code: 'invalid', field, reason? }; 404 { code: 'not_found' } with the switch off; 429 over the
//   write limit.

import { NextResponse } from 'next/server';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';
import { getWinbackSettings, parseWinbackSettings, saveWinbackSettings } from '@/lib/commerce/winback';
import { winbackRemindersEnabled } from '@/lib/commerce/winback-config';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    return NextResponse.json(await getWinbackSettings(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    if (!winbackRemindersEnabled()) throw new StoreError('not_found');
    const caller = await writerOf('winback');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await saveWinbackSettings(caller.staff, parseWinbackSettings(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
