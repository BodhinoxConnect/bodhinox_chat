// GET /api/messenger/callback — Facebook's redirect. The admin who started the login must still be signed in to the same
// workspace and the state must match the signed cookie before any Meta call; the login token is then sealed into an
// httpOnly cookie for the choice of Pages. Always back to Settings, with ?messenger=select or ?messenger=error&code=<fixed
// code>. The state cookie ends only with this person's own answer (any site can open this address). 404 while off.
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { appOrigin } from '@/lib/auth/csrf';
import { isOwnOAuthAnswer } from '@/lib/auth/oauth-answer';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { messengerConfig } from '@/lib/messenger/config';
import {
  completeLogin, MESSENGER_PICK_COOKIE, MESSENGER_SETTINGS_PATH, MESSENGER_STATE_COOKIE, readLoginState,
} from '@/lib/messenger/connection';
import { MessengerError, type MessengerErrorCode } from '@/lib/messenger/errors';
import { actorOf, notHere, setLoginCookie } from '../_lib/route';

export const runtime = 'nodejs';

type CallbackCode = MessengerErrorCode | 'signed_out' | 'denied' | 'plan_limit';

/** `ended`: the person's own answer came back, so the pending sign-in is over. */
function back(outcome: { pickCookie: string } | { code: CallbackCode }, ended = false): NextResponse {
  const target = new URL(MESSENGER_SETTINGS_PATH, appOrigin());
  target.searchParams.set('messenger', 'pickCookie' in outcome ? 'select' : 'error');
  if ('code' in outcome) target.searchParams.set('code', outcome.code);
  const response = NextResponse.redirect(target, { status: 303 });
  if (ended) setLoginCookie(response, MESSENGER_STATE_COOKIE, null);
  if ('pickCookie' in outcome) setLoginCookie(response, MESSENGER_PICK_COOKIE, outcome.pickCookie);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

export async function GET(request: Request) {
  const config = messengerConfig();
  if (!config) return notHere();
  let session;
  try {
    session = await requireSession(request);
  } catch {
    return back({ code: 'signed_out' });
  }
  if (!hasMinRole(session.role, 'admin')) return back({ code: 'forbidden' });
  const params = new URL(request.url).searchParams;
  const cookieState = (await cookies()).get(MESSENGER_STATE_COOKIE)?.value ?? null;
  const own = isOwnOAuthAnswer(session, params.get('state'), readLoginState(config, cookieState));
  if (params.get('error')) return back({ code: 'denied' }, own);
  try {
    return back(await completeLogin(actorOf(session), { state: params.get('state'), cookieState, code: params.get('code') }), own);
  } catch (error) {
    if (error instanceof MessengerError) return back({ code: error.code }, own);
    if (error instanceof PlanLimitError) return back({ code: 'plan_limit' }, own);
    console.error('[messenger] login failed', error instanceof Error ? error.name : 'unknown');
    return back({ code: 'save_failed' }, own);
  }
}
