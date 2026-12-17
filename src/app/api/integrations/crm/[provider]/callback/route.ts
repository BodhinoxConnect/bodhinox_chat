// GET /api/integrations/crm/<provider>/callback (v2.1-d): where the CRM sends the admin back. The same person must still be signed in, with
// the same session, workspace and admin role, as when the sign-in started. Always redirects to Settings with ?crm=<provider>&crm_result=<code>.
// Nothing from the CRM's answer is logged.
import { NextResponse } from 'next/server';
import { readCookie } from '@/lib/auth/cookies';
import { appOrigin } from '@/lib/auth/csrf';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { CrmRequestError, finishCrmConnect } from '@/lib/integrations/crm/connection';
import { crmCookieName, crmCookiePath } from '@/lib/integrations/crm/oauth-state';
import type { CrmErrorCode, CrmProvider } from '@/lib/integrations/crm/providers';
import { crmAvailable } from '@/lib/integrations/crm/registry';
import { crmActorOf, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';

function back(provider: CrmProvider, result: CrmErrorCode | 'connected'): NextResponse {
  const target = new URL('/settings?tab=connections', appOrigin());
  target.searchParams.set('crm', provider);
  target.searchParams.set('crm_result', result);
  const response = NextResponse.redirect(target, { status: 303 });
  response.cookies.set(crmCookieName(provider), '', { path: crmCookiePath(provider), maxAge: 0, httpOnly: true, sameSite: 'lax' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const provider = await crmProviderOf(params);
  if (!provider) return crmNotFound();
  if (!crmAvailable(provider)) return back(provider, 'not_enabled');
  let session;
  try { session = await requireSession(request); } catch { return back(provider, 'signed_out'); }
  if (!hasMinRole(session.role, 'admin')) return back(provider, 'forbidden');
  const query = new URL(request.url).searchParams;
  // The admin said no on the CRM's own page.
  if (query.get('error')) return back(provider, 'denied');
  try {
    await finishCrmConnect(crmActorOf(session), provider, { params: query, cookie: readCookie(request, crmCookieName(provider)) });
    return back(provider, 'connected');
  } catch (error) {
    if (error instanceof CrmRequestError) return back(provider, error.code);
    if (error instanceof PlanLimitError) return back(provider, 'plan_limit');
    console.error('[crm] connection could not be saved', { provider, error: error instanceof Error ? error.name : 'unknown' });
    return back(provider, 'save_failed');
  }
}
