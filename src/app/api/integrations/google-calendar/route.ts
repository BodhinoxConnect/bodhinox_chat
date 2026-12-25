// /api/integrations/google-calendar — the caller's OWN Google Calendar connection (v2.2-g). No id is ever taken.
//   GET     any member: { available, reason, connected, status, google_email, connected_at, is_practitioner,
//           last_read_error_at }. Never a token or a busy time, never a colleague's connection.
//   DELETE  any member: removes their own (revoked at Google best-effort, unless another connection uses the same Google account), audited. Allowed while the switch is off, so a stored
//           token can always be cleared.
// Mutations need the session's Origin + CSRF proof.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { disconnectCalendar, getCalendarConnection } from '@/lib/integrations/google-calendar/connection';
import { calendarActorOf, calendarErrorResponse, calendarMemberMutation, NO_STORE } from '@/lib/integrations/google-calendar/http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    return NextResponse.json(await getCalendarConnection(calendarActorOf(session)), { headers: NO_STORE });
  } catch (error) {
    return calendarErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const session = await calendarMemberMutation(request, 'remove');
    if (session instanceof NextResponse) return session;
    return NextResponse.json(await disconnectCalendar(calendarActorOf(session)), { headers: NO_STORE });
  } catch (error) {
    return calendarErrorResponse(error);
  }
}
