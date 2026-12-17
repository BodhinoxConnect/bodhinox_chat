// v1.4-p, behind LOGIN_DEVICE_ALERTS_ENABLED (404 when off, before the session is read). Admins and owners.
// GET: open sessions of members with a lower role that are in this workspace now:
//   200 { sessions: [{ id, userId, name, email, role, browser, os, device, ip, country, createdAt, lastUsedAt }] }
// DELETE ?id=<session id>: signs that browser out (everywhere, a session is one browser). 404 for any session the
//   caller may not end, so an admin cannot tell that an owner's session exists. One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { loginDeviceAlertsEnabled } from '@/lib/auth/device-alerts-config';
import { listMemberSessions, revokeMemberSession } from '@/lib/auth/device-sessions';
import { ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { requestIp } from '@/lib/auth/request-ip';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = (message: string) => NextResponse.json({ error: { message, code: 'not_found' } }, { status: 404, headers });

async function admin(request: Request) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  return session;
}

export async function GET(request: Request) {
  if (!loginDeviceAlertsEnabled()) return notFound('Not found');
  try {
    return NextResponse.json({ sessions: await listMemberSessions(await admin(request)) }, { headers });
  } catch (error) {
    return authError(error);
  }
}

export async function DELETE(request: Request) {
  if (!loginDeviceAlertsEnabled()) return notFound('Not found');
  try {
    const session = await admin(request);
    await assertMutation(request, session);
    const limit = await checkRateLimit(`memberSessions:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(Object.fromEntries(new URL(request.url).searchParams));
    if (!(await revokeMemberSession(session, id, requestIp(request)))) return notFound('Session not found');
    return NextResponse.json({ revoked: 1 }, { headers });
  } catch (error) {
    return authError(error);
  }
}
