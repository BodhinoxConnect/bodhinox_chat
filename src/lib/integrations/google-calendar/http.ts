// v2.2-g: shared helpers of the /api/integrations/google-calendar routes.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { requireCustomFeature } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { CalendarConnectionError, type CalendarActor } from './connection';

export const NO_STORE = { 'Cache-Control': 'private, no-store' };

export const calendarActorOf = (s: AuthContext): CalendarActor => ({ accountId: s.accountId, userId: s.userId, role: s.role });

/**
 * A change to the member's own connection: live session, Origin + CSRF proof, a rate limit, and agent or above to connect (a
 * custom role: with appointments.manage, as the screen).
 * Any member may remove their own (`remove`): they may have connected before becoming a viewer. Row security on
 * calendar_connections checks the same.
 */
export async function calendarMemberMutation(request: Request, change: 'connect' | 'remove' = 'connect'): Promise<AuthContext | NextResponse> {
  const session = await requireSession(request);
  await assertMutation(request, session);
  if (change === 'connect' && !hasMinRole(session.role, 'agent')) throw new ForbiddenError('Connecting Google Calendar requires an agent role');
  if (change === 'connect') await requireCustomFeature(session, 'appointments.manage');
  const limit = await checkRateLimit(`googleCalendar:${session.userId}`, RATE_LIMITS.adminAction);
  if (!limit.success) return rateLimitResponse(limit);
  return session;
}

/** A refusal as a fixed code with its translated message (Integrations.googleCalendar.errors.*). */
export function calendarErrorResponse(error: unknown): NextResponse {
  if (error instanceof CalendarConnectionError) {
    const status = error.code === 'not_enabled' ? 503 : error.code === 'provider_unreachable' ? 502 : 400;
    return NextResponse.json({ error: getT('Integrations.googleCalendar.errors')(error.code), code: error.code }, { status, headers: NO_STORE });
  }
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
