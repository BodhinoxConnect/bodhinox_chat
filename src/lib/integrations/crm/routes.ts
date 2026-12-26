// Shared by the /api/integrations/crm routes (v2.1-d) and the /api/contacts/<id>/crm routes (v2.1-h).
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { UUID_RE } from '@/lib/contacts/profile';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { CrmRequestError, type CrmActor } from './connection';
import { isCrmProvider, type CrmProvider } from './providers';
import { crmAvailable } from './registry';

export const CRM_NO_STORE = { 'Cache-Control': 'private, no-store' };
export const crmNotFound = () => NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: CRM_NO_STORE });
export const crmJson = (body: unknown) => NextResponse.json(body, { headers: CRM_NO_STORE });

export const crmActorOf = (s: AuthContext): CrmActor => ({ accountId: s.accountId, userId: s.userId, sessionId: s.sessionId, role: s.role });

export async function crmProviderOf(params: Promise<{ provider: string }>): Promise<CrmProvider | null> {
  const { provider } = await params;
  return isCrmProvider(provider) ? provider : null;
}

/** A read only an admin may make. */
export async function crmAdminRead(request: Request, contacts?: AccountRole): Promise<CrmActor> {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('CRM settings require an admin role');
  if (contacts) requireAreaRole(session, 'contacts', contacts);
  return crmActorOf(session);
}

/**
 * `contacts`, here and below (v3.2-a): the level a custom role needs in contacts too, for a route that lists customers or starts
 * sending them to another service.
 * A change by an admin: live session, Origin and CSRF proof, role, rate limit. Row-level security asks for an admin too.
 */
export async function crmAdminMutation(request: Request, contacts?: AccountRole): Promise<CrmActor | NextResponse> {
  const session = await requireSession(request);
  await assertMutation(request, session);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('CRM settings require an admin role');
  if (contacts) requireAreaRole(session, 'contacts', contacts);
  const limit = await checkRateLimit(`crm:${session.userId}`, RATE_LIMITS.adminAction);
  return limit.success ? crmActorOf(session) : rateLimitResponse(limit);
}

/** A fixed code with its translated text; anything else as the other routes answer it. */
export function crmErrorResponse(error: unknown): NextResponse {
  if (error instanceof CrmRequestError)
    return NextResponse.json({ error: getT('Crm.errors')(error.code), code: error.code }, { status: error.status, headers: CRM_NO_STORE });
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** v2.1-h. A change by an agent or above on one contact: live session, Origin and CSRF proof, role. The route adds its own rate limit. */
export async function crmAgentMutation(request: Request): Promise<CrmActor> {
  const session = await requireSession(request);
  await assertMutation(request, session);
  if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('This action requires an agent role');
  return crmActorOf(session);
}

/** The contact and CRM of a /api/contacts/<id>/crm/<provider> route; null (404) for a bad id, an unknown CRM or one that is switched off here. */
export async function crmContactOf(params: Promise<{ id: string; provider: string }>): Promise<{ contactId: string; provider: CrmProvider } | null> {
  const { id } = await params;
  const provider = await crmProviderOf(params);
  return UUID_RE.test(id) && provider && crmAvailable(provider) ? { contactId: id, provider } : null;
}

export const crmAccepted = (body: unknown) => NextResponse.json(body, { status: 202, headers: CRM_NO_STORE });
