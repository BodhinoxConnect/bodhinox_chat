import { cookies, headers } from 'next/headers';
import { getAuthPrisma } from '@/lib/db/prisma';
import { cookieNames, readCookie } from './cookies';
import { verifyAccessToken } from './jwt';
import { assertCsrf, assertOrigin } from './csrf';
import { areaRole, customPhoneMask, customRoleOf, type CustomRole, type CustomRoleRow } from './custom-roles';
import { ForbiddenError, UnauthorizedError } from './errors';
import { ipAllowedForSession } from './ip-allowlist';
import { ipAllowlistEnabled } from './ip-allowlist-config';
import { mfaTeamEnforcementEnabled } from './mfa-config';
import { requestIp } from './request-ip';
import { isAccountRole, type AccountRole } from './roles';
import { areaOfPath } from './route-areas';
import { readRouteHeader } from './route-header';
import { noteMaskedCustomMember, readCachedSession, sessionCacheKey, writeCachedSession } from './session-cache';
import { sessionEndSql } from './session-lifetime';

export interface AuthContext {
  userId: string;
  accountId: string;
  /** With a custom role (v3.2-a): the level of the area this request belongs to, never above the base role. */
  role: AccountRole;
  /** Only for a member with a custom role: its levels, for a route that answers for several areas (areaRole). */
  customRole?: CustomRole;
  sessionId: string;
  expiresAt: number;
  /** v1.4-q: may only set up two-step login, which the workspace requires. Only resolveEnrollmentSession returns it. */
  enrollmentOnly?: true;
  user: {
    id: string;
    email: string;
    user_metadata: { full_name: string };
    created_at?: string;
  };
}
type SessionRow = CustomRoleRow & {
  user_id: string;
  csrf_hash: string;
  account_id: string;
  role: string;
  email: string;
  full_name: string;
  expires_at: Date;
  created_at: Date;
  enrollment_only: boolean;
  mask_phone_numbers?: boolean;
};
/** The CSRF hash read with each resolved session, so assertMutation needs no second query. */
const csrfHashes = new WeakMap<AuthContext, string>();
/** A fresh copy per request (callers never share one object), carrying its CSRF hash. */
function issue(context: AuthContext, csrfHash: string): AuthContext {
  const copy = { ...context, user: { ...context.user, user_metadata: { ...context.user.user_metadata } } };
  csrfHashes.set(copy, csrfHash);
  return copy;
}
/** v1.4-s: the workspace's allowed addresses. Checked per request, also for a cached session, and before any CRM data. */
async function addressAllowed(request: Request | undefined, accountId: string): Promise<boolean> {
  if (!ipAllowlistEnabled()) return true;
  return ipAllowedForSession(accountId, requestIp(request ?? new Headers(await headers())));
}
/**
 * v3.2-a: a custom role works at the level of the area of this request. The stored context keeps the standing role; the
 * area is read again for every request, also for a cached session. No access, or an address without an area: 403.
 */
async function forRequest(request: Request | undefined, context: AuthContext): Promise<AuthContext> {
  if (!context.customRole) return context;
  const path = request ? new URL(request.url).pathname : readRouteHeader(await headers());
  const area = path === null ? null : areaOfPath(path);
  // A page is never refused here (its screen says so); it reads with the lowest role, and its data comes from the API.
  const role = area === 'page' ? 'viewer' : area && areaRole(context, area);
  if (!role) throw new ForbiddenError('Your role has no access to this part of the workspace');
  return { ...context, role };
}
// A user with a verified factor must pass it at sign-in. A session whose workspace requires a factor the user does
// not have (enrollment_only, v1.4-q) resolves only for the enrolment endpoints, and is never cached.
async function resolve(
  request: Request | undefined,
  allowEnrollment: boolean
): Promise<AuthContext | null> {
  const cookie = request
    ? readCookie(request, cookieNames().access)
    : (await cookies()).get(cookieNames().access)?.value;
  const refresh = request
    ? readCookie(request, cookieNames().refresh)
    : (await cookies()).get(cookieNames().refresh)?.value;
  const authorization = request
    ? request.headers.get('authorization')
    : (await headers()).get('authorization');
  const bearer = authorization?.startsWith('Bearer ')
    ? authorization.slice(7).trim()
    : undefined;
  // A request must select one identity transport; API keys are separately resolved by their own endpoint contract.
  if ((cookie || refresh) && bearer) return null;
  const token = cookie ?? bearer;
  if (!token) return null;
  let claims;
  try {
    claims = await verifyAccessToken(token);
  } catch {
    return null;
  }
  // The access token was verified above (signature and expiry); the cache is keyed by its hash.
  const cacheKey = sessionCacheKey(token);
  const cached = readCachedSession<AuthContext>(cacheKey);
  if (cached)
    return (await addressAllowed(request, cached.value.accountId)) ? issue(await forRequest(request, cached.value), cached.csrfHash) : null;
  const rows = await getAuthPrisma().$queryRaw<SessionRow[]>`
    SELECT s.user_id, s.account_id, ${sessionEndSql()} AS expires_at, s.csrf_hash, s.enrollment_only, u.email, u.full_name, u.created_at, m.role,
      m.mask_phone_numbers, m.custom_role_id, r.name AS custom_role_name, r.base_role AS custom_base_role, r.access AS custom_access,
      r.restricted_permissions AS custom_restricted
    FROM auth_sessions s JOIN auth_users u ON u.id=s.user_id
    JOIN account_memberships m ON m.user_id=s.user_id AND m.account_id=s.account_id
    LEFT JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
    WHERE s.id=${claims.sid}::uuid AND s.user_id=${claims.sub}::uuid AND s.account_id=${claims.tenant_id}::uuid
      AND s.revoked_at IS NULL AND ${sessionEndSql()}>NOW() AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
      AND (NOT EXISTS(SELECT 1 FROM auth_mfa_factors f WHERE f.user_id=u.id AND f.verified_at IS NOT NULL) OR s.mfa_verified_at IS NOT NULL)`;
  const row = rows[0];
  if (!row || !isAccountRole(row.role)) return null;
  const restricted = row.enrollment_only && mfaTeamEnforcementEnabled();
  if (restricted && !allowEnrollment) return null;
  const customRole = customRoleOf(row);
  noteMaskedCustomMember(row.account_id, row.user_id, customPhoneMask(customRole, row.mask_phone_numbers));
  const context: AuthContext = {
    userId: row.user_id,
    accountId: row.account_id,
    role: row.role,
    ...(customRole && { customRole }),
    sessionId: claims.sid,
    expiresAt: Math.min(
      claims.exp,
      Math.floor(row.expires_at.getTime() / 1000)
    ),
    user: {
      id: row.user_id,
      email: row.email,
      user_metadata: { full_name: row.full_name },
      created_at: row.created_at.toISOString(),
    },
  };
  if (restricted)
    return (await addressAllowed(request, context.accountId))
      ? issue({ ...(await forRequest(request, context)), enrollmentOnly: true }, row.csrf_hash)
      : null;
  writeCachedSession(cacheKey, { value: context, userId: context.userId, accountId: context.accountId,
    sessionId: context.sessionId, csrfHash: row.csrf_hash }, context.expiresAt * 1000);
  return (await addressAllowed(request, context.accountId)) ? issue(await forRequest(request, context), row.csrf_hash) : null;
}
export async function resolveSession(
  request?: Request
): Promise<AuthContext | null> {
  return resolve(request, false);
}
/** Restricted identity for the MFA enrollment endpoints; never use this to authorize CRM data. */
export async function resolveEnrollmentSession(
  request?: Request
): Promise<AuthContext | null> {
  return resolve(request, true);
}
export async function requireSession(request?: Request): Promise<AuthContext> {
  const context = await resolveSession(request);
  if (!context) throw new UnauthorizedError();
  return context;
}
export async function assertMutation(
  request: Request,
  context: AuthContext
): Promise<void> {
  const authorization = request.headers.get('authorization');
  if (
    authorization?.startsWith('Bearer ') &&
    !readCookie(request, cookieNames().access) &&
    !readCookie(request, cookieNames().refresh)
  ) {
    let claims;
    try {
      claims = await verifyAccessToken(authorization.slice(7).trim());
    } catch {
      throw new UnauthorizedError();
    }
    if (
      claims.sid !== context.sessionId ||
      claims.sub !== context.userId ||
      claims.tenant_id !== context.accountId
    )
      throw new UnauthorizedError();
    return;
  }
  assertOrigin(request);
  // Read with the session itself (at most SESSION_CACHE_TTL_MS ago); a context built elsewhere reads it here.
  const known = csrfHashes.get(context);
  if (known !== undefined) return assertCsrf(request, known);
  const rows = await getAuthPrisma().$queryRaw<{ csrf_hash: string }[]>`
    SELECT csrf_hash FROM auth_sessions WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid
      AND revoked_at IS NULL AND expires_at>NOW()`;
  if (!rows[0]) throw new UnauthorizedError();
  assertCsrf(request, rows[0].csrf_hash);
}
