// Shared by the /api/integrations/crm routes (v2.1-d).
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { CrmRequestError, type CrmActor } from './connection';
import { isCrmProvider, type CrmProvider } from './providers';

export const CRM_NO_STORE = { 'Cache-Control': 'private, no-store' };
export const crmNotFound = () => NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: CRM_NO_STORE });
export const crmJson = (body: unknown) => NextResponse.json(body, { headers: CRM_NO_STORE });

export const crmActorOf = (s: AuthContext): CrmActor => ({ accountId: s.accountId, userId: s.userId, sessionId: s.sessionId, role: s.role });

export async function crmProviderOf(params: Promise<{ provider: string }>): Promise<CrmProvider | null> {
  const { provider } = await params;
  return isCrmProvider(provider) ? provider : null;
}

/** A read only an admin may make. */
export async function crmAdminRead(request: Request): Promise<CrmActor> {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('CRM settings require an admin role');
  return crmActorOf(session);
}

/** A change by an admin: live session, Origin and CSRF proof, role, rate limit. Row-level security asks for an admin too. */
export async function crmAdminMutation(request: Request): Promise<CrmActor | NextResponse> {
  const session = await requireSession(request);
  await assertMutation(request, session);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('CRM settings require an admin role');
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
