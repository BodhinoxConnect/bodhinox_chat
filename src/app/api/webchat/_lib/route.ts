// Shared helpers of the /api/webchat admin routes (V1.2 website chat, wave 1). Order in every handler:
// switch (404) -> session (401) -> Origin + CSRF for mutations (403) -> admin role (403) -> rate limit
// (429) -> body (400) -> withTenant.
import { NextResponse } from 'next/server';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import type { TenantContext } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { WebchatError } from '@/lib/webchat/widgets';

export const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

/** WEBCHAT_ENABLED is off: the route does not exist. */
export const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

export const tenantOf = (session: AuthContext): TenantContext =>
  ({ accountId: session.accountId, userId: session.userId, role: session.role });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

/**
 * A workspace admin: live session; for a mutation also Origin + CSRF proof (in addition to
 * src/proxy.ts) and a per-user rate limit (bucket names the action).
 */
export async function admin(request: Request, mutate: boolean, bucket: string): Promise<AuthContext | NextResponse> {
  const session = await requireSession(request);
  if (mutate) await assertMutation(request, session);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Website chat settings require an admin role');
  if (mutate) {
    const result = await checkRateLimit(`webchat:${bucket}:${session.userId}`, RATE_LIMITS.adminAction);
    if (!result.success) return rateLimitResponse(result);
  }
  return session;
}

/** Fixed error bodies: a WebchatError code, plan_limit (402), else the shared auth/500 mapping. */
export function routeError(error: unknown): NextResponse {
  if (error instanceof WebchatError) return json({ error: error.code }, error.status);
  if (error instanceof PlanLimitError) return json({ error: 'plan_limit' }, 402);
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', NO_STORE['Cache-Control']);
  return response;
}

/** Reads a JSON body of at most 16 KB; anything unparsable or larger is null. */
export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text().catch(() => null);
  if (text === null || text.length > 16_384) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
