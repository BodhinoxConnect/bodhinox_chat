// POST /api/integrations/google-calendar/connect — agent or above, for their own calendar (v2.2-g). Starts the Google
// authorization (PKCE S256): returns { url } (Google's consent page) and sets the signed, httpOnly state cookie the callback
// checks. 503 not_enabled while GOOGLE_CALENDAR_ENABLED or the OAuth client is missing, 402 on a plan without
// appointments. Origin + CSRF proof required.

import { NextResponse } from 'next/server';
import { appOrigin } from '@/lib/auth/csrf';
import {
  CALENDAR_OAUTH_COOKIE, CALENDAR_OAUTH_COOKIE_PATH, CALENDAR_STATE_TTL_MS, requireCalendarPlan, startCalendarConnect,
} from '@/lib/integrations/google-calendar/connection';
import { calendarActorOf, calendarErrorResponse, calendarMemberMutation, NO_STORE } from '@/lib/integrations/google-calendar/http';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    const session = await calendarMemberMutation(request);
    if (session instanceof NextResponse) return session;
    const actor = calendarActorOf(session);
    const { authorizeUrl, cookie } = startCalendarConnect(actor);
    await requireCalendarPlan(actor);
    const response = NextResponse.json({ url: authorizeUrl }, { headers: NO_STORE });
    response.cookies.set(CALENDAR_OAUTH_COOKIE, cookie, {
      httpOnly: true,
      secure: appOrigin().startsWith('https:'),
      // The callback is a top-level navigation from Google, which Lax allows.
      sameSite: 'lax',
      path: CALENDAR_OAUTH_COOKIE_PATH,
      maxAge: Math.floor(CALENDAR_STATE_TTL_MS / 1000),
    });
    return response;
  } catch (error) {
    return calendarErrorResponse(error);
  }
}
