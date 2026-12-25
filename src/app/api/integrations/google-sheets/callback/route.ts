// GET /api/integrations/google-sheets/callback — Google's OAuth redirect (Stage 5, 5G). Checks
// that the admin who started the authorization is still signed in to the same workspace with the
// admin role, verifies the state against the signed cookie, exchanges the code (PKCE) and stores
// the encrypted refresh token. Always redirects back to Settings with ?google_sheets=<outcome> and
// clears the state cookie only for the person's own answer (any other site can open this address). Nothing from Google's answer is logged.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { appOrigin } from '@/lib/auth/csrf';
import { isOwnOAuthAnswer } from '@/lib/auth/oauth-answer';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { googleSheetsConfig } from '@/lib/integrations/google-sheets/config';
import {
  finishSheetsConnect, readSheetsState, SHEETS_OAUTH_COOKIE, SHEETS_OAUTH_COOKIE_PATH, SHEETS_SETTINGS_PATH, SheetsConnectionError,
} from '@/lib/integrations/google-sheets/connection';
import { sheetsActorOf } from '@/lib/integrations/google-sheets/http';

export const runtime = 'nodejs';

/** `ended`: the person's own answer came back, so the pending sign-in is over. */
function back(outcome: string, ended = false): NextResponse {
  const target = new URL(SHEETS_SETTINGS_PATH, appOrigin());
  target.searchParams.set('google_sheets', outcome);
  const response = NextResponse.redirect(target, { status: 303 });
  if (ended) response.cookies.set(SHEETS_OAUTH_COOKIE, '', { path: SHEETS_OAUTH_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function GET(request: Request) {
  const config = googleSheetsConfig();
  if (!config) return back('not_enabled');
  let session;
  try {
    session = await requireSession(request);
  } catch {
    return back('signed_out');
  }
  if (!hasMinRole(session.role, 'admin')) return back('forbidden');
  const params = new URL(request.url).searchParams;
  const cookie = (await cookies()).get(SHEETS_OAUTH_COOKIE)?.value ?? null;
  // Only this person's own answer ends the pending sign-in; any site can open this address.
  const own = isOwnOAuthAnswer(session, params.get('state'), readSheetsState(config.clientSecret, cookie));
  // The admin declined on Google's consent page.
  if (params.get('error')) return back('denied', own);
  try {
    await finishSheetsConnect(sheetsActorOf(session), {
      code: params.get('code') ?? '',
      state: params.get('state') ?? '',
      cookie,
    });
    return back('connected', own);
  } catch (error) {
    if (error instanceof SheetsConnectionError) return back(error.code, own);
    console.error('[google sheets] connection could not be saved', { error: error instanceof Error ? error.name : 'unknown' });
    return back('save_failed', own);
  }
}
