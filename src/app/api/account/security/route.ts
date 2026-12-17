// v1.4-p, behind LOGIN_DEVICE_ALERTS_ENABLED (404 when off, before the session is read).
// GET (admins and owners): 200 { approveNewDevices, emailConfigured }.
// PUT (owners) { approveNewDevices: boolean }: same answer. 409 email_unavailable when turning it on without
//   SMTP: nobody on a new device could sign in. 409 sign_in_again when this session has no known device (it is older than
//   the switch): the owner's next sign-in would be refused. The device the owner did it from stays approved. One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { loadApproveNewDevices, saveApproveNewDevices } from '@/lib/account/security-settings';
import { loginDeviceAlertsEnabled } from '@/lib/auth/device-alerts-config';
import { markDeviceApproved } from '@/lib/auth/device-trust';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });
const emailConfigured = () => !!process.env.SMTP_URL && !!process.env.AUTH_EMAIL_FROM;

async function member(request: Request, minimum: AccountRole) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, minimum)) throw new ForbiddenError('Insufficient workspace role');
  return { session, tenant: { accountId: session.accountId, userId: session.userId, role: session.role } };
}

export async function GET(request: Request) {
  if (!loginDeviceAlertsEnabled()) return off();
  try {
    const { tenant } = await member(request, 'admin');
    return NextResponse.json({ approveNewDevices: await loadApproveNewDevices(tenant), emailConfigured: emailConfigured() }, { headers });
  } catch (error) {
    return authError(error);
  }
}

export async function PUT(request: Request) {
  if (!loginDeviceAlertsEnabled()) return off();
  try {
    const { session, tenant } = await member(request, 'owner');
    await assertMutation(request, session);
    const limit = await checkRateLimit(`securitySettings:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { approveNewDevices } = z.object({ approveNewDevices: z.boolean() }).strict().parse(await request.json());
    if (approveNewDevices && !emailConfigured())
      throw new AuthError('Set up outgoing email before approving new devices', 409, 'email_unavailable');
    if (approveNewDevices && !(await markDeviceApproved(session.sessionId)))
      throw new AuthError('Sign out and sign in again on this device first, then turn this on', 409, 'sign_in_again');
    await saveApproveNewDevices(tenant, approveNewDevices);
    return NextResponse.json({ approveNewDevices, emailConfigured: emailConfigured() }, { headers });
  } catch (error) {
    return authError(error);
  }
}
