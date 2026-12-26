// v1.4-r, behind MFA_WHATSAPP_CODE_ENABLED or MFA_SMS_CODE_ENABLED (404 when both are off, before the session is read). The
// number a member may use for sign-in codes on WhatsApp or by SMS (v2.3-c). Admins and owners only: a member has no way to write a number.
// GET: 200 { phone, status: 'none' | 'pending' | 'confirmed', usesWhatsApp, usesSms? }. 404 not_member for anyone the caller may
//   not manage (an admin: owners, admins and themselves), in this workspace or not.
// PUT { phone: string with country code | null, currentPassword?, mfaCode? }: same answer. The caller confirms with their
//   password (or a recent Google sign-in) and, if they have one, their second step; that code also covers the numbers they
//   set for other members in the next five minutes. 401 mfa_required carries sent, and limited when no code could be sent
//   because of a send limit. 400 phone_invalid. One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { getMemberPhone, saveMemberPhone } from '@/lib/auth/member-phones';
import { smsCodesEnabled } from '@/lib/auth/mfa-sms-config';
import { whatsappCodesEnabled } from '@/lib/auth/mfa-whatsapp-config';
import { requestIp } from '@/lib/auth/request-ip';
import { hasMinRole } from '@/lib/auth/roles';
import { enforceAuthRateLimit } from '@/lib/auth/service';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const enabled = () => whatsappCodesEnabled() || smsCodesEnabled();
const missing = () => NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });
const schema = z.object({
  phone: z.string().max(32).nullable(),
  currentPassword: z.string().min(1).max(1024).optional(),
  mfaCode: z.string().min(1).max(100).optional(),
}).strict();
type Params = { params: Promise<{ id: string }> };

async function admin(request: Request) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  return session;
}

export async function GET(request: Request, { params }: Params) {
  if (!enabled()) return missing();
  try {
    const session = await admin(request);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return missing();
    return NextResponse.json(await getMemberPhone(session, id.toLowerCase()), { headers });
  } catch (error) {
    return authError(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  if (!enabled()) return missing();
  try {
    const session = await admin(request);
    await assertMutation(request, session);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return missing();
    const limit = await checkRateLimit(`loginPhone:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = schema.parse(await request.json());
    const phone = input.phone === null ? null : parseInternationalPhone(input.phone);
    if (input.phone !== null && !phone)
      throw new AuthError('Enter the phone number with its country code, for example +919876543210', 400, 'phone_invalid');
    // Accepts a password and a code, so guesses are limited like everywhere else.
    await enforceAuthRateLimit('login-phone', session.userId);
    return NextResponse.json(await saveMemberPhone(session, id.toLowerCase(), phone, {
      password: input.currentPassword, mfaCode: input.mfaCode, ip: requestIp(request) }), { headers });
  } catch (error) {
    return authError(error);
  }
}
