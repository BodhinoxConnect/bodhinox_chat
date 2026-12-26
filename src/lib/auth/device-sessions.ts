import { Prisma } from '@prisma/client';
import { getAuthPrisma } from '@/lib/db/prisma';
import { auditAfterCommit } from './audit-after-commit';
import { loginDeviceAlertsEnabled } from './device-alerts-config';
import { AuthError } from './errors';
import { ACCOUNT_ROLES, type AccountRole } from './roles';
import type { AuthContext } from './session';
import { forgetCachedSessions } from './session-cache';
import { sessionEndSql } from './session-lifetime';
import { parseUserAgent, storableUserAgent, type DeviceInfo } from './user-agent';

export interface DeviceSession extends DeviceInfo {
  id: string;
  current: boolean;
  createdAt: string;
  lastUsedAt: string;
  /** Kept for existing clients; see ip and country. */
  location: null;
  /** Where the session was created from (v1.4-p): absent while LOGIN_DEVICE_ALERTS_ENABLED is off, null for older sessions. */
  ip?: string | null;
  country?: string | null;
}
type Row = { id: string; user_agent: string | null; created_at: Date; last_used_at: Date; ip: string | null; country: string | null };
const place = (row: Row) => (loginDeviceAlertsEnabled() ? { ip: row.ip, country: row.country } : {});

/**
 * Records the device for a session that has none yet. Sign-in through Google stores it directly;
 * password sign-in can call this after login, and the device list fills in the current session.
 */
export async function recordSessionDevice(
  sessionId: string,
  userAgent: string | null | undefined
): Promise<void> {
  const value = storableUserAgent(userAgent);
  if (!value) return;
  await getAuthPrisma()
    .$executeRaw`UPDATE auth_sessions SET user_agent=${value} WHERE id=${sessionId}::uuid AND user_agent IS NULL`;
}

/** The signed-in user's active sessions, newest activity first. Refresh rotation marks activity. */
export async function listDeviceSessions(
  context: Pick<AuthContext, 'userId' | 'sessionId'>
): Promise<DeviceSession[]> {
  const rows = await getAuthPrisma().$queryRaw<Row[]>`
    SELECT s.id,s.user_agent,s.created_at,host(s.ip) AS ip,s.country,GREATEST(s.created_at,COALESCE(MAX(r.created_at),s.created_at)) AS last_used_at
    FROM auth_sessions s LEFT JOIN auth_refresh_tokens r ON r.session_id=s.id
    WHERE s.user_id=${context.userId}::uuid AND s.revoked_at IS NULL AND ${sessionEndSql()}>NOW()
    GROUP BY s.id ORDER BY last_used_at DESC LIMIT 100`;
  return rows.map((row) => ({
    id: row.id,
    current: row.id === context.sessionId,
    ...parseUserAgent(row.user_agent),
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at.toISOString(),
    location: null,
    ...place(row),
  }));
}

export interface MemberSession extends DeviceInfo {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: AccountRole;
  ip: string | null;
  country: string | null;
  createdAt: string;
  lastUsedAt: string;
}
/** A member with a custom role based on admin (v3.2-a) counts as an admin here: only the owner sees and ends their sessions. */
const RANK = Prisma.sql`CASE WHEN cr.base_role='admin' THEN 'admin' ELSE m.role::text END`;
const CUSTOM_ROLE = Prisma.sql`LEFT JOIN account_roles cr ON cr.account_id=m.account_id AND cr.id=m.custom_role_id`;
type ActingMember = Pick<AuthContext, 'userId' | 'accountId' | 'role'>;
/** Roles strictly below the caller's: an admin never sees, or learns about, an owner's or another admin's session. */
export const rolesBelow = (role: AccountRole): string[] => ACCOUNT_ROLES.slice(0, ACCOUNT_ROLES.indexOf(role));

/** Open sessions of lower-role members that are in the caller's workspace now (v1.4-p). */
export async function listMemberSessions(context: ActingMember): Promise<MemberSession[]> {
  const rows = await getAuthPrisma().$queryRaw<(Row & { user_id: string; full_name: string; email: string; role: AccountRole })[]>`
    SELECT s.id,s.user_id,s.user_agent,s.created_at,host(s.ip) AS ip,s.country,u.full_name,u.email,m.role::text AS role,
      GREATEST(s.created_at,COALESCE((SELECT MAX(r.created_at) FROM auth_refresh_tokens r WHERE r.session_id=s.id),s.created_at)) AS last_used_at
    FROM auth_sessions s JOIN account_memberships m ON m.account_id=s.account_id AND m.user_id=s.user_id ${CUSTOM_ROLE} JOIN auth_users u ON u.id=s.user_id
    WHERE s.account_id=${context.accountId}::uuid AND s.user_id<>${context.userId}::uuid AND s.revoked_at IS NULL AND ${sessionEndSql()}>NOW()
      AND ${RANK}=ANY(${rolesBelow(context.role)}::text[])
    ORDER BY last_used_at DESC LIMIT 500`;
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    name: row.full_name,
    email: row.email,
    role: row.role,
    ...parseUserAgent(row.user_agent),
    ip: row.ip,
    country: row.country,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at.toISOString(),
  }));
}

/** Ends one of those sessions. False when it is not one of them, whatever the reason. */
export async function revokeMemberSession(context: ActingMember, sessionId: string, ip?: string | null): Promise<boolean> {
  const [ended] = await getAuthPrisma().$queryRaw<{ user_id: string }[]>`
    UPDATE auth_sessions s SET revoked_at=NOW() FROM account_memberships m ${CUSTOM_ROLE}
    WHERE s.id=${sessionId}::uuid AND s.account_id=${context.accountId}::uuid AND s.user_id<>${context.userId}::uuid
      AND s.revoked_at IS NULL AND ${sessionEndSql()}>NOW() AND m.account_id=s.account_id AND m.user_id=s.user_id
      AND ${RANK}=ANY(${rolesBelow(context.role)}::text[])
    RETURNING s.user_id`;
  if (!ended) return false;
  forgetCachedSessions({ userId: ended.user_id, sessionId });
  await auditAfterCommit('auth.member_session_revoked', ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${context.accountId}::uuid,${context.userId}::uuid,'auth.member_session_revoked',${sessionId},${JSON.stringify({ memberId: ended.user_id })}::jsonb)`);
  return true;
}

type ActingSession = Pick<AuthContext, 'userId' | 'accountId' | 'sessionId'>;
/** One audit row for the sessions this call ended, after they are ended: it never brings one back. */
async function auditRevoked(context: ActingSession, count: number, ip: string | null | undefined): Promise<void> {
  if (!count) return;
  await auditAfterCommit('auth.sessions_revoked', ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${context.accountId}::uuid,${context.userId}::uuid,'auth.sessions_revoked',${context.sessionId},${JSON.stringify({ count })}::jsonb)`);
}
/** Revokes one of the user's other sessions. The current one is ended with sign-out instead. */
export async function revokeDeviceSession(
  context: ActingSession,
  sessionId: string,
  ip?: string | null
): Promise<boolean> {
  if (sessionId === context.sessionId)
    throw new AuthError('Use sign out to end this session', 400, 'current_session');
  const count = await getAuthPrisma().$executeRaw`
    UPDATE auth_sessions SET revoked_at=NOW()
    WHERE id=${sessionId}::uuid AND user_id=${context.userId}::uuid AND revoked_at IS NULL`;
  forgetCachedSessions({ userId: context.userId, sessionId });
  await auditRevoked(context, count, ip);
  return count > 0;
}

export async function revokeOtherDeviceSessions(context: ActingSession, ip?: string | null): Promise<number> {
  const count = await getAuthPrisma().$executeRaw`
    UPDATE auth_sessions SET revoked_at=NOW()
    WHERE user_id=${context.userId}::uuid AND id<>${context.sessionId}::uuid AND revoked_at IS NULL`;
  forgetCachedSessions({ userId: context.userId });
  await auditRevoked(context, count, ip);
  return count;
}
