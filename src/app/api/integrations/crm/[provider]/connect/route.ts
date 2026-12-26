// POST /api/integrations/crm/<provider>/connect (v2.1-d), admin with Origin and CSRF proof. A CRM with a sign-in page answers { url } and
// sets the signed cookie its answer is checked against; one with keys (v2.1-g) is connected from the body. 503 while it is switched off.
import { NextResponse } from 'next/server';
import { appOrigin } from '@/lib/auth/csrf';
import { connectCrmWithKeys, CrmRequestError, startCrmConnect } from '@/lib/integrations/crm/connection';
import { CRM_STATE_TTL_MS, crmCookieName, crmCookiePath } from '@/lib/integrations/crm/oauth-state';
import { CRM_PROVIDER_AUTH } from '@/lib/integrations/crm/providers';
import { crmAdapter } from '@/lib/integrations/crm/registry';
import { crmAdminMutation, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';
const MAX_BODY = 4096;

/** { options } for a CRM with choices before the sign-in. An unreadable body is null, which the adapter refuses. */
async function optionsOf(request: Request): Promise<unknown> {
  const body = await request.text();
  if (!body) return undefined;
  if (body.length > MAX_BODY) return null;
  try { return (JSON.parse(body) as { options?: unknown } | null)?.options ?? null; } catch { return null; }
}

export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  try {
    const actor = await crmAdminMutation(request, 'admin');
    if (actor instanceof NextResponse) return actor;
    const provider = await crmProviderOf(params);
    if (!provider) return crmNotFound();
    if (CRM_PROVIDER_AUTH[provider] === 'keys') {
      const body = await request.text();
      if (body.length > MAX_BODY) throw new CrmRequestError('invalid_request');
      let keys: unknown = null;
      try { keys = JSON.parse(body || 'null'); } catch { throw new CrmRequestError('invalid_request'); }
      await connectCrmWithKeys(actor, provider, keys);
      return crmJson({ connected: true });
    }
    const { url, cookie } = startCrmConnect(actor, provider, crmAdapter(provider).parseConnectOptions ? await optionsOf(request) : undefined);
    const response = crmJson({ url });
    response.cookies.set(crmCookieName(provider), cookie, {
      httpOnly: true, secure: appOrigin().startsWith('https:'), path: crmCookiePath(provider), maxAge: Math.floor(CRM_STATE_TTL_MS / 1000),
      // The CRM sends the admin back with a top-level navigation, which Lax allows.
      sameSite: 'lax',
    });
    return response;
  } catch (error) {
    return crmErrorResponse(error);
  }
}
