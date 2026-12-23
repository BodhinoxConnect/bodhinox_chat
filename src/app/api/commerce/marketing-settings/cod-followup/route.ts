// The follow-up of unanswered cash-on-delivery questions (v3.1-f): the workspace's settings.
// COD_FOLLOWUP_ENABLED off: 404 {} before the session is read, like an unknown address.
// GET: agents and above. 200 the CodFollowupView (lib/commerce/cod-followup-settings.ts).
// PUT { enabled, reminder_gap_minutes, final_gap_minutes, auto_cancel } (admins).
//   200 the same view; 400 { error, code: 'invalid' }; 429 over the write limit.
// CSRF: session mutations pass the proxy's assertMutation.

import { NextResponse } from 'next/server';
import { codFollowupEnabled } from '@/lib/commerce/cod-followup-rules';
import { CodFollowupError, getCodFollowup, parseCodFollowupInput, saveCodFollowup } from '@/lib/commerce/cod-followup-settings';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { storeErrorResponse } from '@/lib/commerce/store-settings';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({}, { status: 404, headers: NO_STORE });

function errorResponse(error: unknown): NextResponse {
  if (error instanceof CodFollowupError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
  return storeErrorResponse(error);
}

export async function GET() {
  if (!codFollowupEnabled()) return notFound();
  try {
    return NextResponse.json(await getCodFollowup(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!codFollowupEnabled()) return notFound();
  try {
    const caller = await writerOf('cod-followup');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await saveCodFollowup(caller.staff, parseCodFollowupInput(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}
