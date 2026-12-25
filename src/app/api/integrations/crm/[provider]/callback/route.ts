// GET /api/integrations/crm/<provider>/callback (v2.1-d): where the CRM sends the admin back. The same person must still be signed in, with
// the same session, workspace and admin role, as when the sign-in started. Redirects to Settings with ?crm=<provider>&crm_result=<code>; 404 while
// the switch is off, and for a CRM without an OAuth sign-in.
// Nothing from the CRM's answer is logged. The pending sign-in's cookie goes only when the answer carries its state: another site can open this
// address too, and must not end a sign-in that is under way. Left alone, the cookie lasts 10 minutes.
import { NextResponse } from 'next/server';
import { readCookie } from '@/lib/auth/cookies';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { CrmRequestError, finishCrmConnect, isOwnCrmAnswer } from '@/lib/integrations/crm/connection';
import { crmCookieName, crmCookiePath } from '@/lib/integrations/crm/oauth-state';
import type { CrmErrorCode, CrmProvider } from '@/lib/integrations/crm/providers';
import { crmAdapter, crmAvailable } from '@/lib/integrations/crm/registry';
import { crmActorOf, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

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

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const provider = await crmProviderOf(params);
  if (!provider || !crmAvailable(provider)) return crmNotFound();
  // A CRM connected with keys (LeadSquared) has no sign-in to come back from.
  const adapter = crmAdapter(provider);
  if (adapter.auth !== 'oauth' || !adapter.exchangeCode) return crmNotFound();
  let session;
  try { session = await requireSession(request); } catch { return back(provider, 'signed_out'); }
  if (!hasMinRole(session.role, 'admin')) return back(provider, 'forbidden');
  const actor = crmActorOf(session);
  const query = new URL(request.url).searchParams;
  const answer = { params: query, cookie: readCookie(request, crmCookieName(provider)) };
  const own = isOwnCrmAnswer(actor, provider, answer);
  // The admin said no on the CRM's own page.
  if (query.get('error')) return back(provider, 'denied', own);
  try {
    await finishCrmConnect(actor, provider, answer);
    return back(provider, 'connected', own);
  } catch (error) {
    if (error instanceof CrmRequestError) return back(provider, error.code, own);
    if (error instanceof PlanLimitError) return back(provider, 'plan_limit', own);
    console.error('[crm] connection could not be saved', { provider, error: error instanceof Error ? error.name : 'unknown' });
    return back(provider, 'save_failed', own);
  }
}
