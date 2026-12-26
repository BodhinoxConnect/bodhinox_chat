// GET /api/integrations/crm/<provider>/callback (v2.1-d): where the CRM sends the admin back. The same person must still be signed in, with
// the same session, workspace and admin role, as when the sign-in started. Redirects to Settings with ?crm=<provider>&crm_result=<code>; 404 while
// the switch is off, and for a CRM without an OAuth sign-in.
// Nothing from the CRM's answer is logged. The pending sign-in's cookie goes only when the answer carries its state: another site can open this
// address too, and must not end a sign-in that is under way. Left alone, the cookie lasts 10 minutes.
// A sign-in started on the phone app's hand-off page goes its own way instead (src/lib/mobile/handoff-callback.ts).
import { NextResponse } from 'next/server';
import { readCookie } from '@/lib/auth/cookies';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { CrmRequestError, finishCrmConnect, isOwnCrmAnswer, type CrmActor } from '@/lib/integrations/crm/connection';
import { crmCookieName, crmCookiePath, readCrmState } from '@/lib/integrations/crm/oauth-state';
import type { CrmErrorCode, CrmProvider } from '@/lib/integrations/crm/providers';
import { crmAdapter, crmAvailable } from '@/lib/integrations/crm/registry';
import { crmActorOf, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';
import { handoffCallback, isHandoffAnswer } from '@/lib/mobile/handoff-callback';

export const runtime = 'nodejs';

function back(provider: CrmProvider, result: CrmErrorCode | 'connected', ended = false): NextResponse {
  const target = new URL('/settings?tab=connections', appOrigin());
  target.searchParams.set('crm', provider);
  target.searchParams.set('crm_result', result);
  const response = NextResponse.redirect(target, { status: 303 });
  if (ended) response.cookies.set(crmCookieName(provider), '', { path: crmCookiePath(provider), maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** The outcome code. The caller has checked who `actor` is and may do. */
async function connect(actor: CrmActor, provider: CrmProvider, answer: { params: URLSearchParams; cookie: string | undefined }): Promise<CrmErrorCode | 'connected'> {
  // The admin said no on the CRM's own page.
  if (answer.params.get('error')) return 'denied';
  try {
    await finishCrmConnect(actor, provider, answer);
    return 'connected';
  } catch (error) {
    if (error instanceof CrmRequestError) return error.code;
    if (error instanceof PlanLimitError) return 'plan_limit';
    console.error('[crm] connection could not be saved', { provider, error: error instanceof Error ? error.name : 'unknown' });
    return 'save_failed';
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const provider = await crmProviderOf(params);
  if (!provider || !crmAvailable(provider)) return crmNotFound();
  // A CRM connected with keys (LeadSquared) has no sign-in to come back from.
  const adapter = crmAdapter(provider);
  if (adapter.auth !== 'oauth' || !adapter.exchangeCode) return crmNotFound();
  const query = new URL(request.url).searchParams;
  const answer = { params: query, cookie: readCookie(request, crmCookieName(provider)) };
  const pending = readCrmState(adapter.stateSecret(), answer.cookie, query.get('state') ?? '');
  // The state names its CRM: one of another CRM is refused there.
  if (isHandoffAnswer(pending, query.get('state')))
    return handoffCallback(request, `crm:${provider}`, pending, { name: crmCookieName(provider), path: crmCookiePath(provider) }, (actor) => connect(actor, provider, answer));
  let session;
  try { session = await requireSession(request); } catch { return back(provider, 'signed_out'); }
  if (!hasMinRole(session.role, 'admin')) return back(provider, 'forbidden');
  const actor = crmActorOf(session);
  const own = isOwnCrmAnswer(actor, provider, answer);
  return back(provider, await connect(actor, provider, answer), own);
}
