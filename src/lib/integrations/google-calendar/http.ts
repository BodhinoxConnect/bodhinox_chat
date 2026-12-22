// v2.2-g: shared helpers of the /api/integrations/google-calendar routes.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { CalendarConnectionError, type CalendarActor } from './connection';

export const NO_STORE = { 'Cache-Control': 'private, no-store' };

export const calendarActorOf = (s: AuthContext): CalendarActor => ({ accountId: s.accountId, userId: s.userId, role: s.role });

/**
 * A change to the member's own connection: live session, Origin + CSRF proof, agent or above, a rate limit. Row security on
 * calendar_connections also requires an agent and the member's own row.
 */
export async function calendarMemberMutation(request: Request): Promise<AuthContext | NextResponse> {
  const session = await requireSession(request);
  await assertMutation(request, session);
  if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Connecting Google Calendar requires an agent role');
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
