// GET /api/instagram/unified/callback — the Facebook Login for Business redirect
// of Instagram API with Unified Login. Checks that the admin who started the
// login is still signed in to the same workspace and verifies the state against
// the signed cookie (before any Meta call), then exchanges the code. One shared
// Instagram account is connected at once (?instagram=connected); several set the
// sealed choice cookie (?instagram_unified=select). Failures redirect with
// ?instagram=error&code=<fixed code>. Always clears the state cookie. No token or
// Meta text ever reaches the URL.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { unifiedLoginConfig } from '@/lib/instagram/config';
import { InstagramError } from '@/lib/instagram/errors';
import {
  completeUnifiedLogin, logUnified, UNIFIED_COOKIE_PATH, UNIFIED_PICK_COOKIE, UNIFIED_SETTINGS_PATH, UNIFIED_STATE_COOKIE, UNIFIED_TTL_MS,
  type UnifiedLoginOutcome,
} from '@/lib/instagram/unified-login';
import { actorOf, CALLBACK_ERROR_CODES, type CallbackErrorCode } from '../../_lib/route';

export const runtime = 'nodejs';

const cookieBase = () => ({ path: UNIFIED_COOKIE_PATH, httpOnly: true, sameSite: 'lax' as const, secure: appOrigin().startsWith('https:') });

function back(outcome: UnifiedLoginOutcome | { code: CallbackErrorCode }): NextResponse {
  const target = new URL(UNIFIED_SETTINGS_PATH, appOrigin());
  if ('instagramAccountId' in outcome) target.searchParams.set('instagram', 'connected');
  else if ('pickCookie' in outcome) target.searchParams.set('instagram_unified', 'select');
  else {
    target.searchParams.set('instagram', 'error');
    target.searchParams.set('code', outcome.code);
  }
  const response = NextResponse.redirect(target, { status: 303 });
  response.cookies.set(UNIFIED_STATE_COOKIE, '', { ...cookieBase(), maxAge: 0 });
  if ('pickCookie' in outcome)
    response.cookies.set(UNIFIED_PICK_COOKIE, outcome.pickCookie, { ...cookieBase(), maxAge: Math.floor(UNIFIED_TTL_MS / 1000) });
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

/** Meta's error words (e.g. access_denied, user_denied) only: letters, digits and underscores, at most 40. */
function safeWord(value: string | null): string | null {
  return value && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : value ? 'other' : null;
}

function codeOf(error: unknown): CallbackErrorCode {
  if (error instanceof PlanLimitError) return 'feature_unavailable';
  if (error instanceof InstagramError && (CALLBACK_ERROR_CODES as readonly string[]).includes(error.code))
    return error.code as CallbackErrorCode;
  return 'save_failed';
}

export async function GET(request: Request) {
  if (!unifiedLoginConfig()) return back({ code: 'instagram_not_enabled' });
  let session;
  try {
    session = await requireSession(request);
  } catch {
    logUnified('callback_failed', { code: 'signed_out' });
    return back({ code: 'signed_out' });
  }
  if (!hasMinRole(session.role, 'admin')) {
    logUnified('callback_failed', { code: 'forbidden' });
    return back({ code: 'forbidden' });
  }
  const params = new URL(request.url).searchParams;
  // The admin declined on Meta's consent page (Meta's fixed reason words only, cut short).
  if (params.get('error')) {
    logUnified('callback_failed', { code: 'denied', metaError: safeWord(params.get('error')), metaReason: safeWord(params.get('error_reason')) });
    return back({ code: 'denied' });
  }
  try {
    return back(await completeUnifiedLogin(actorOf(session), {
      state: params.get('state'),
      cookieState: (await cookies()).get(UNIFIED_STATE_COOKIE)?.value ?? null,
      code: params.get('code'),
    }));
  } catch (error) {
    const code = codeOf(error);
    if (code === 'save_failed') console.error('[instagram] unified login failed', error instanceof Error ? error.name : 'unknown');
    // Meta failures are logged with their step where they happen; this line covers the checks before Meta.
    else if (code === 'state_mismatch' || code === 'invalid_request' || code === 'feature_unavailable') logUnified('callback_failed', { code });
    return back({ code });
  }
}
