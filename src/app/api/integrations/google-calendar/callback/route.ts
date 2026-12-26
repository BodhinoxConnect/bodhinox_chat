// GET /api/integrations/google-calendar/callback — Google's OAuth redirect (v2.2-g). Checks that the member who started the
// authorization is still signed in to the same workspace, as an agent or above, verifies the state against the signed cookie,
// exchanges the code (PKCE) and stores the encrypted refresh token as their own connection. Always redirects back to
// Appointments > Team with ?google_calendar=<outcome>, and clears the state cookie only for the person's own answer (any other
// site can open this address). Nothing from Google's answer is logged.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { appOrigin } from '@/lib/auth/csrf';
import { requireCustomFeature } from '@/lib/auth/custom-roles';
import { isOwnOAuthAnswer } from '@/lib/auth/oauth-answer';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { googleCalendarConfig } from '@/lib/integrations/google-calendar/config';
import {
  CALENDAR_OAUTH_COOKIE, CALENDAR_OAUTH_COOKIE_PATH, CALENDAR_RETURN_PATH, CalendarConnectionError, finishCalendarConnect, readCalendarState,
} from '@/lib/integrations/google-calendar/connection';
import { calendarActorOf } from '@/lib/integrations/google-calendar/http';

export const runtime = 'nodejs';

/** `ended`: the person's own answer came back, so the pending sign-in is over. */
function back(outcome: string, ended = false): NextResponse {
  const target = new URL(CALENDAR_RETURN_PATH, appOrigin());
  target.searchParams.set('google_calendar', outcome);
  const response = NextResponse.redirect(target, { status: 303 });
  if (ended) response.cookies.set(CALENDAR_OAUTH_COOKIE, '', { path: CALENDAR_OAUTH_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function GET(request: Request) {
  const config = googleCalendarConfig();
  if (!config) return back('not_enabled');
  let session;
  try {
    session = await requireSession(request);
  } catch {
    return back('signed_out');
  }
  if (!hasMinRole(session.role, 'agent')) return back('forbidden');
  try {
    await requireCustomFeature(session, 'appointments.manage');
  } catch (error) {
    if (error instanceof ForbiddenError) return back('forbidden');
    throw error;
  }
  const params = new URL(request.url).searchParams;
  const cookie = (await cookies()).get(CALENDAR_OAUTH_COOKIE)?.value ?? null;
  const own = isOwnOAuthAnswer(session, params.get('state'), readCalendarState(config.clientSecret, cookie));
  // The member declined on Google's consent page.
  if (params.get('error')) return back('denied', own);
  try {
    await finishCalendarConnect(calendarActorOf(session), {
      code: params.get('code') ?? '',
      state: params.get('state') ?? '',
      cookie,
    });
    return back('connected', own);
  } catch (error) {
    if (error instanceof CalendarConnectionError) return back(error.code, own);
    console.error('[google calendar] connection could not be saved', { error: error instanceof Error ? error.name : 'unknown' });
    return back('save_failed', own);
  }
}
