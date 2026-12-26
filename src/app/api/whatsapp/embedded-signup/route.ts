// POST /api/whatsapp/embedded-signup (admin), one of:
//   { code, waba_id, phone_number_id, pin? }  connect the number the admin picked in
//       Meta's Embedded Signup popup. pin is the number's existing 6-digit two-step
//       PIN, if it has one; without it a fresh PIN is set and returned once.
//   { onboarding: 'biz_app', code, waba_id, phone_number_id? }  a WhatsApp Business app
//       (coexistence) number: only with WHATSAPP_COEXISTENCE_ENABLED=true (else 403
//       coexistenceDisabled). No registration and no PIN; the contacts and history
//       requests are queued with the connected state.
//   { config_id, pin }  retry registration of that saved number with the admin's PIN
//       and its stored token, after 'pinMismatch' / 'pinLocked' (no new signup code).
// The code is exchanged server side; the token is stored encrypted and never
// returned; the PIN is never logged. Safe to retry: the row is keyed on
// phone_number_id and finished steps are skipped (see lib/whatsapp/embedded-signup-connect).
//
// 200 { number, created, pin }   pin is a PIN generated now, shown once (null if unchanged or admin-supplied)
// 4xx/5xx { error, code, step, meta?, pin?, config_id? }   config_id on pinMismatch / pinLocked
// 503 when NEXT_PUBLIC_META_APP_ID / NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID / the app secret are missing.

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { embeddedSignupAnswer, embeddedSignupLimit, embeddedSignupRefusal } from '@/lib/whatsapp/embedded-signup-request';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    const tenant = { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role };
    const refused = (await embeddedSignupRefusal(tenant)) ?? (await embeddedSignupLimit(tenant));
    if (refused) return refused;
    return await embeddedSignupAnswer(tenant, await request.json().catch(() => null));
  } catch (error) {
    return toErrorResponse(error);
  }
}
