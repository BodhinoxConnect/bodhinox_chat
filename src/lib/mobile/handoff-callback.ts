// The second way into the four sign-in callbacks (Shopify, Google Sheets, Zoom, CRM): for a sign-in that was started on the
// phone app's hand-off page. The signed state names the hand-off, the browser must hold that hand-off's own cookie, and the
// member and the workspace come from the stored row. A website sign-in in the same browser is never read here.
import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { readCookie } from '@/lib/auth/cookies';
import { appOrigin } from '@/lib/auth/csrf';
import { ForbiddenError } from '@/lib/auth/errors';
import { ipAllowedForSession } from '@/lib/auth/ip-allowlist';
import { requestIp } from '@/lib/auth/request-ip';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { HANDOFF_DONE_PATH, mobileHandoffEnabled, type HandoffNote, type HandoffResult } from './config';
import { actorOfCookie, finishHandoff, handoffCookieName, setHandoffCookies, type HandoffActor } from './handoff';
import { integrationRefusal, type IntegrationProvider } from './handoff-integrations';

/** The part every provider's signed state has. */
interface SignedState { nonce: string; accountId: string; userId: string; expiresAt: number; handoffId?: string }

/**
 * Whether the answer belongs to a sign-in of the hand-off page: `state` is the browser's own state cookie with a valid
 * signature, it names a hand-off, and the address carries its value. Anything else is the website's own path.
 */
export function isHandoffAnswer<T extends SignedState>(state: T | null, returned: string | null): state is T & { handoffId: string } {
  if (!state?.handoffId || !returned) return false;
  const given = Buffer.from(returned), expected = Buffer.from(state.nonce);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The hand-off's member as they are now, or why the answer is refused. */
export async function handoffCallbackActor(request: Request, state: SignedState & { handoffId: string }, provider: IntegrationProvider): Promise<HandoffActor | HandoffResult> {
  if (!mobileHandoffEnabled() || state.expiresAt < Date.now()) return 'ended';
  const actor = await actorOfCookie(readCookie(request, handoffCookieName('callback')), 'integration');
  if (!actor || actor.handoffId !== state.handoffId || actor.provider !== provider
    || actor.accountId !== state.accountId || actor.userId !== state.userId) return 'ended';
  if (!(await ipAllowedForSession(actor.accountId, requestIp(request)))) return 'notAvailable';
  try {
    return (await integrationRefusal(actor, provider)) ? 'notAvailable' : actor;
  } catch (error) {
    if (error instanceof ForbiddenError) return 'notAdmin';
    if (error instanceof PlanLimitError) return 'notAvailable';
    throw error;
  }
}

/** The callbacks' own outcome codes, as the last page says them; any other code is 'notFinished'. */
const RESULTS: Partial<Record<string, HandoffResult>> = {
  denied: 'cancelled', forbidden: 'notAdmin', not_enabled: 'notAvailable', not_configured: 'notAvailable', feature_unavailable: 'notAvailable',
  plan_limit: 'full', connected_elsewhere: 'elsewhere', zoom_account_in_use: 'elsewhere', webhooks_failed: 'partly',
  missing_scopes: 'access', missing_permission: 'access', api_disabled: 'access', no_refresh_token: 'access', no_email: 'access',
};

/**
 * Finishes the sign-in for the hand-off's member and always ends on the fixed page /m/handoff/done. `connect` is the
 * callback's own work, given who it is for; it answers with the callback's outcome code, and `appLeft` as Shopify's callback has it.
 */
export async function handoffCallback(request: Request, provider: IntegrationProvider, state: SignedState & { handoffId: string },
  cookie: { name: string; path: string }, connect: (actor: HandoffActor) => Promise<string | { outcome: string; appLeft?: boolean }>): Promise<NextResponse> {
  let result: HandoffResult | null = 'notFinished', note: HandoffNote | null = null, spent = false;
  try {
    const actor = await handoffCallbackActor(request, state, provider);
    if (typeof actor === 'string') result = actor;
    // Before the provider is asked: of two answers at the same time one goes on, and one hand-off takes one answer.
    else if (!(spent = await finishHandoff(actor))) result = 'ended';
    else {
      const answer = await connect(actor), { outcome, appLeft } = typeof answer === 'string' ? { outcome: answer, appLeft: false } : answer;
      note = appLeft ? 'app_left' : outcome === 'cancel_not_allowed' ? outcome : null;
      result = outcome === 'connected' || outcome === 'cancel_not_allowed' ? null : RESULTS[outcome] ?? 'notFinished';
    }
  } catch (error) {
    console.error('[mobile-handoff] sign-in not finished', { provider, error: error instanceof Error ? error.name : 'unknown' });
  }
  const target = new URL(HANDOFF_DONE_PATH, appOrigin());
  if (result) target.searchParams.set('result', result);
  if (note) target.searchParams.set('note', note);
  const response = NextResponse.redirect(target, { status: 303 });
  response.cookies.set(cookie.name, '', { path: cookie.path, maxAge: 0, httpOnly: true, sameSite: 'lax' });
  // Only this hand-off's own cookies: a refused answer may stand beside a newer hand-off in the same browser.
  if (spent) setHandoffCookies(response, '', 'integration');
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
