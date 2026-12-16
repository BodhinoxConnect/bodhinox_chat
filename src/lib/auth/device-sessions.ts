import { getAuthPrisma } from '@/lib/db/prisma';
import { AuthError } from './errors';
import { setAuditIp } from './request-ip';
import type { AuthTransaction } from './service';
import type { AuthContext } from './session';
import { forgetCachedSessions } from './session-cache';
import { parseUserAgent, storableUserAgent, type DeviceInfo } from './user-agent';

export interface DeviceSession extends DeviceInfo {
  id: string;
  current: boolean;
  createdAt: string;
  lastUsedAt: string;
  /** Not collected: no IP address or location is stored on sessions (sign-ins are in the audit log with one). */
  location: null;
}
type Row = { id: string; user_agent: string | null; created_at: Date; last_used_at: Date };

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
    SELECT s.id,s.user_agent,s.created_at,GREATEST(s.created_at,COALESCE(MAX(r.created_at),s.created_at)) AS last_used_at
    FROM auth_sessions s LEFT JOIN auth_refresh_tokens r ON r.session_id=s.id
    WHERE s.user_id=${context.userId}::uuid AND s.revoked_at IS NULL AND s.expires_at>NOW()
    GROUP BY s.id ORDER BY last_used_at DESC LIMIT 100`;
  return rows.map((row) => ({
    id: row.id,
    current: row.id === context.sessionId,
    ...parseUserAgent(row.user_agent),
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at.toISOString(),
    location: null,
  }));
}

type ActingSession = Pick<AuthContext, 'userId' | 'accountId' | 'sessionId'>;
/** One audit row for ended sessions, in the transaction that ended them. */
async function auditRevoked(tx: AuthTransaction, context: ActingSession, count: number, ip: string | null | undefined): Promise<void> {
  if (!count) return;
  await setAuditIp(tx, ip);
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${context.accountId}::uuid,${context.userId}::uuid,'auth.sessions_revoked',${context.sessionId},${JSON.stringify({ count })}::jsonb)`;
}
/** Revokes one of the user's other sessions. The current one is ended with sign-out instead. */
export async function revokeDeviceSession(
  context: ActingSession,
  sessionId: string,
  ip?: string | null
): Promise<boolean> {
  if (sessionId === context.sessionId)
    throw new AuthError('Use sign out to end this session', 400, 'current_session');
  const count = await getAuthPrisma().$transaction(async (tx) => {
    const ended = await tx.$executeRaw`
      UPDATE auth_sessions SET revoked_at=NOW()
      WHERE id=${sessionId}::uuid AND user_id=${context.userId}::uuid AND revoked_at IS NULL`;
    await auditRevoked(tx, context, ended, ip);
    return ended;
  });
  forgetCachedSessions({ userId: context.userId, sessionId });
  return count > 0;
}

export async function revokeOtherDeviceSessions(context: ActingSession, ip?: string | null): Promise<number> {
  const count = await getAuthPrisma().$transaction(async (tx) => {
    const ended = await tx.$executeRaw`
      UPDATE auth_sessions SET revoked_at=NOW()
      WHERE user_id=${context.userId}::uuid AND id<>${context.sessionId}::uuid AND revoked_at IS NULL`;
    await auditRevoked(tx, context, ended, ip);
    return ended;
  });
  forgetCachedSessions({ userId: context.userId });
  return count;
}
