// Shared answers of the /api/messenger routes (v2.3-f): private, uncached, errors as { error: <fixed code> }.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { InstagramError } from '@/lib/instagram/errors';
import { MESSENGER_COOKIE_PATH, MESSENGER_TTL_MS } from '@/lib/messenger/connection';
import { MessengerError, type MessengerErrorCode } from '@/lib/messenger/errors';
import { NO_STORE } from '../../instagram/_lib/route';

export { actorOf, adminMutation, NO_STORE, readJson } from '../../instagram/_lib/route';

export const errorAnswer = (code: MessengerErrorCode, extra: object = {}): NextResponse =>
  NextResponse.json({ error: code, ...extra }, { status: new MessengerError(code).status, headers: NO_STORE });

/** While Messenger is off or not configured: before any session, database or Meta work. */
export const notHere = () => errorAnswer('not_found');

export const planAnswer = (message?: string, extra: object = {}): NextResponse =>
  NextResponse.json({ error: 'plan_limit', ...(message && { message }), ...extra }, { status: 402, headers: NO_STORE });

export function routeError(error: unknown): NextResponse {
  // InstagramError: adminMutation, shared with the Instagram routes, answers `forbidden` with it.
  if (error instanceof MessengerError || error instanceof InstagramError)
    return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
  if (error instanceof PlanLimitError) return planAnswer(error.message);
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', NO_STORE['Cache-Control']);
  return response;
}

/** Sets a cookie of the sign-in, or clears it (null). Lax: Facebook's answer is a top-level navigation. */
export function setLoginCookie(response: NextResponse, name: string, value: string | null): void {
  response.cookies.set(name, value ?? '', { httpOnly: true, sameSite: 'lax', secure: appOrigin().startsWith('https:'),
    path: MESSENGER_COOKIE_PATH, maxAge: value === null ? 0 : Math.floor(MESSENGER_TTL_MS / 1000) });
}
