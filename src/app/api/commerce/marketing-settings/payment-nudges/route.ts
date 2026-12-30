// "Pay now instead of cash on delivery" and payment link reminders (ie-f): the workspace's settings.
// Both switches off (COD_TO_PREPAID_ENABLED, PAYMENT_REMINDERS_ENABLED): 404 {} before the session is read, like an unknown address.
// GET: agents and above. 200 the PaymentNudgeView (lib/payments/nudge-settings.ts).
// PUT { cod_prepaid?: { enabled, percent_bps, valid_hours, template: { name, language } | null },
//       reminders?: { enabled, gap1_minutes, gap2_minutes | null, template | null, instagram? } } (admins); a half left out is not changed.
//   `instagram` ("Also on Instagram") is in the view, and accepted, only while INSTAGRAM_PAYMENT_REMINDERS_ENABLED is on.
//   200 the same view; 400 { error, code: 'invalid' | 'template_not_found' | 'wrong_category' | 'unavailable' } ('unavailable': that
//   half's switch is off); 429 over the write limit.
// CSRF: session mutations pass the proxy's assertMutation.

import { NextResponse } from 'next/server';
import { readBody, readerOf, writerOf } from '@/lib/commerce/marketing-http';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { codToPrepaidEnabled, paymentRemindersEnabled } from '@/lib/payments/nudge-flags';
import { getPaymentNudges, parsePaymentNudgeInput, PaymentNudgeError, savePaymentNudges } from '@/lib/payments/nudge-settings';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const off = () => !codToPrepaidEnabled() && !paymentRemindersEnabled();
const notFound = () => NextResponse.json({}, { status: 404, headers: NO_STORE });

function errorResponse(error: unknown): NextResponse {
  if (error instanceof PaymentNudgeError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
  return storeErrorResponse(error);
}

export async function GET() {
  if (off()) return notFound();
  try {
    return NextResponse.json(await getPaymentNudges(await readerOf()), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (off()) return notFound();
  try {
    const caller = await writerOf('payment-nudges');
    if ('response' in caller) return caller.response;
    return NextResponse.json(await savePaymentNudges(caller.staff, parsePaymentNudgeInput(await readBody(request))), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}
