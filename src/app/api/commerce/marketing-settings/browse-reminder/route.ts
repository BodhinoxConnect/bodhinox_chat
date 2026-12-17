// Browse reminders (v1.4-b, behind BROWSE_REMINDER_ENABLED): the store's switch, wait and marketing template.
// GET: agents and above. 200 { available: true, enabled, delay_minutes, template_name, language, template_usable, stats }; with the
//   switch off { available: false }.
// PUT { enabled, delay_minutes, template: { name, language } | null } (admins). 200 the same shape; 400 { code: 'invalid', field, reason? };
//   404 { code: 'not_found' } with the switch off; 429 over the write limit.

import { NextResponse } from 'next/server';
import { browseReminderEnabled } from '@/lib/commerce/browse-reminder-config';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { getBrowseSettings, parseBrowseSettings, saveBrowseSettings } from '@/lib/commerce/marketing-settings';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    return NextResponse.json(await getBrowseSettings(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    if (!browseReminderEnabled()) throw new StoreError('not_found');
    const caller = await writerOf('browse-reminder');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await saveBrowseSettings(caller.staff, parseBrowseSettings(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
