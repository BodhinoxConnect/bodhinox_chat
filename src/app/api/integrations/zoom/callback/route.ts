// GET /api/integrations/zoom/callback — Zoom's OAuth redirect. Checks that the
// admin who started the authorization is still signed in to the same workspace
// and still holds integrations.meetings, verifies the state against the signed
// cookie, exchanges the code (PKCE), checks the granted scopes, reads the Zoom
// account and stores the encrypted tokens. Always redirects back to Settings →
// Meetings & shipping with ?zoom=<outcome>, and clears the state cookie only for
// the person's own answer (any other site can open this address). A sign-in started on
// the phone app's hand-off page goes its own way instead (src/lib/mobile/handoff-callback.ts).

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { appOrigin } from '@/lib/auth/csrf';
import { isOwnOAuthAnswer } from '@/lib/auth/oauth-answer';
import { requirePermission } from '@/lib/auth/permissions';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { zoomConfig } from '@/lib/meetings/config';
import { finishZoomConnect, readZoomState, ZOOM_OAUTH_COOKIE, ZOOM_OAUTH_COOKIE_PATH, ZOOM_SETTINGS_PATH } from '@/lib/meetings/connection';
import { MeetingError, type MeetingActor } from '@/lib/meetings/types';
import { handoffCallback, isHandoffAnswer } from '@/lib/mobile/handoff-callback';
import { actorOf } from '../_lib/http';

export const runtime = 'nodejs';

/** `ended`: the person's own answer came back, so the pending sign-in is over. */
function back(outcome: string, ended = false): NextResponse {
  const target = new URL(ZOOM_SETTINGS_PATH, appOrigin());
  target.searchParams.set('zoom', outcome);
  const response = NextResponse.redirect(target, { status: 303 });
  if (ended) response.cookies.set(ZOOM_OAUTH_COOKIE, '', { path: ZOOM_OAUTH_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** The outcome code. The caller has checked who `actor` is and may do. */
async function connect(actor: MeetingActor, params: URLSearchParams, cookie: string | null): Promise<string> {
  // The admin declined on Zoom's consent page.
  if (params.get('error')) return 'denied';
  try {
    await finishZoomConnect(actor, { code: params.get('code') ?? '', state: params.get('state') ?? '', cookie });
    return 'connected';
  } catch (error) {
    if (error instanceof MeetingError) return error.code;
    console.error('Zoom connection could not be saved', error instanceof Error ? error.name : 'unknown');
    return error instanceof PlanLimitError ? 'plan_limit' : 'save_failed';
  }
}

export async function GET(request: Request) {
  const config = zoomConfig();
  if (!config) return back('not_configured');
  const params = new URL(request.url).searchParams;
  const cookie = (await cookies()).get(ZOOM_OAUTH_COOKIE)?.value ?? null;
  const pending = readZoomState(config.clientSecret, cookie);
  if (isHandoffAnswer(pending, params.get('state')))
    return handoffCallback(request, 'zoom', pending, { name: ZOOM_OAUTH_COOKIE, path: ZOOM_OAUTH_COOKIE_PATH }, (actor) => connect(actor, params, cookie));
  let session;
  try {
    session = await requireSession(request);
  } catch {
    return back('signed_out');
  }
  if (!hasMinRole(session.role, 'admin')) return back('forbidden');
  try {
    await requirePermission(actorOf(session), 'integrations.meetings');
  } catch {
    return back('forbidden');
  }
  // Only this person's own answer ends the pending sign-in; any site can open this address.
  const own = isOwnOAuthAnswer(session, params.get('state'), pending);
  const outcome = await connect(actorOf(session), params, cookie);
  return back(outcome === 'plan_limit' ? 'save_failed' : outcome, own);
}
