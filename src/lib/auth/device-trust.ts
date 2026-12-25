import { randomUUID } from 'node:crypto';
import { getAuthPrisma } from '@/lib/db/prisma';
import { countryOf } from '@/lib/geo/country';
import { auditAfterCommit } from './audit-after-commit';
import { deviceCookieName, readCookie } from './cookies';
import { appOrigin, hashToken, randomToken } from './csrf';
import { APPROVE_TTL_MS, BLOCK_TTL_MS, DEVICE_ALERT_JOB, loginDeviceAlertsEnabled } from './device-alerts-config';
import { authEmailTransport, sendAuthEmail } from './email';
import { approveDeviceEmail, newDeviceEmail, type SignInDetails } from './email-content';
import { AuthError } from './errors';
import { hashPassword } from './password';
import { requestIp } from './request-ip';
import { enforceAuthRateLimit, type AuthTransaction } from './service';
import { forgetCachedSessions } from './session-cache';
import { parseUserAgent, storableUserAgent } from './user-agent';
import { userEmailLocale } from './user-email-locale';

/**
 * v1.4-p: which browsers a person signs in from (LOGIN_DEVICE_ALERTS_ENABLED).
 *
 * A browser is known by a random token in its own cookie; only the hash is stored. A sign-in from a new one
 * queues an email with a "This wasn't me" link. In a workspace with "Approve new devices" the sign-in is
 * refused instead, with no session created, until the emailed link approves the browser; the person then
 * signs in again. Opening an emailed link changes nothing: both actions need a POST.
 */
export const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SignInClient {
  userAgent: string | null;
  ip: string | null;
  country: string | null;
  deviceToken: string | null;
}
/** The browser behind a sign-in request. Undefined while the switch is off, so sign-in runs as before. */
export function signInClient(request: Request): SignInClient | undefined {
  if (!loginDeviceAlertsEnabled()) return undefined;
  const token = readCookie(request, deviceCookieName());
  return {
    userAgent: storableUserAgent(request.headers.get('user-agent')),
    ip: requestIp(request),
    country: countryOf(request.headers),
    deviceToken: token && DEVICE_TOKEN.test(token) ? token : null,
  };
}

/** The sign-in was right but the browser is not approved yet; the caller keeps `deviceToken` in its cookie. */
export class DeviceApprovalRequiredError extends AuthError {
  constructor(readonly deviceToken: string) {
    super('This workspace approves new devices. Open the link we emailed you, then sign in again.', 403, 'device_approval_required');
  }
}

async function approvalRequired(tx: AuthTransaction, accountId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ approve_new_devices: boolean }[]>`
    SELECT approve_new_devices FROM account_security_settings WHERE account_id=${accountId}::uuid`;
  return rows[0]?.approve_new_devices === true;
}

/** At most this many alert emails per person in 24 hours, and this many unapproved devices without a session. */
const MAX_ALERTS_PER_DAY = 5;
const MAX_IDLE_DEVICES = 50;
/** With the user row locked. A client that never sends its device token back is a new device at every sign-in. */
async function pruneDevices(tx: AuthTransaction, userId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM auth_known_devices WHERE id IN (
    SELECT d.id FROM auth_known_devices d WHERE d.user_id=${userId}::uuid AND d.approved_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM auth_sessions s WHERE s.user_id=d.user_id AND s.device_id=d.id)
    ORDER BY d.last_seen_at DESC OFFSET ${MAX_IDLE_DEVICES})`;
}

type DeviceRow = { id: string; approved_at: Date | null; alert_claimed_at: Date | null; blocked_at: Date | null };
export type DeviceDecision = { deviceId: string; deviceToken: string; alert: boolean };
/**
 * Inside the sign-in transaction, with the user row locked and after the second step: records the browser, or
 * throws (nothing is written) when the workspace wants it approved first. `alert`: an email is still owed.
 */
export async function decideDevice(
  tx: AuthTransaction,
  input: { userId: string; accountId: string; client: SignInClient }
): Promise<DeviceDecision> {
  const { userId, client } = input;
  const deviceToken = client.deviceToken ?? randomToken();
  const hash = hashToken(deviceToken);
  const [device] = await tx.$queryRaw<DeviceRow[]>`
    SELECT id,approved_at,alert_claimed_at,blocked_at FROM auth_known_devices
    WHERE user_id=${userId}::uuid AND device_hash=${hash} FOR UPDATE`;
  const known = device && !device.blocked_at ? device : undefined;
  if (!known?.approved_at && (await approvalRequired(tx, input.accountId))) throw new DeviceApprovalRequiredError(deviceToken);
  if (known) {
    await tx.$executeRaw`UPDATE auth_known_devices SET last_seen_at=NOW(),user_agent=COALESCE(${client.userAgent},user_agent) WHERE id=${known.id}::uuid`;
    return { deviceId: known.id, deviceToken, alert: !known.approved_at && !known.alert_claimed_at };
  }
  // The first sign-in right after signing up is no news to anyone. The account must be new as well: confirming
  // a changed email address also sets email_verified_at.
  const [fresh] = device ? [] : await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM auth_users u WHERE u.id=${userId}::uuid AND u.created_at>NOW()-INTERVAL '1 day'
      AND u.email_verified_at>NOW()-INTERVAL '1 hour' AND NOT EXISTS(SELECT 1 FROM auth_known_devices d WHERE d.user_id=u.id)`;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO auth_known_devices(user_id,device_hash,user_agent,alert_claimed_at)
    VALUES(${userId}::uuid,${hash},${client.userAgent},${fresh ? new Date() : null}::timestamptz)
    ON CONFLICT(user_id,device_hash) DO UPDATE SET user_agent=EXCLUDED.user_agent,last_seen_at=NOW(),
      approved_at=NULL,blocked_at=NULL,alert_claimed_at=NULL
    RETURNING id`;
  await pruneDevices(tx, userId);
  return { deviceId: row.id, deviceToken, alert: !fresh };
}

/**
 * For a session about to move into `accountId`: undefined when it may, else its device id (null for a session
 * created before the switch was on, whose person has to sign in again).
 */
export async function unapprovedDevice(
  tx: AuthTransaction,
  sessionId: string,
  accountId: string
): Promise<{ deviceId: string | null } | undefined> {
  if (!loginDeviceAlertsEnabled() || !(await approvalRequired(tx, accountId))) return undefined;
  const rows = await tx.$queryRaw<{ id: string | null; approved: boolean }[]>`
    SELECT d.id,(d.approved_at IS NOT NULL AND d.blocked_at IS NULL) AS approved
    FROM auth_sessions s LEFT JOIN auth_known_devices d ON d.id=s.device_id WHERE s.id=${sessionId}::uuid`;
  return rows[0]?.approved ? undefined : { deviceId: rows[0]?.id ?? null };
}
/** A move refused by unapprovedDevice. */
export class SwitchApprovalError extends AuthError {
  constructor(readonly deviceId: string | null) {
    super(
      deviceId
        ? 'This workspace approves new devices. Open the link we emailed you, then try again.'
        : 'This workspace approves new devices. Sign out and sign in again on this device.',
      403,
      'device_approval_required'
    );
  }
}

type LinkPurpose = 'device_approve' | 'device_block';
async function insertLink(
  tx: AuthTransaction,
  userId: string,
  purpose: LinkPurpose,
  metadata: { deviceId: string; accountId: string; country: string | null; alert?: true }
): Promise<{ id: string; link: string }> {
  const id = randomUUID(), token = randomToken();
  const expires = new Date(Date.now() + (purpose === 'device_approve' ? APPROVE_TTL_MS : BLOCK_TTL_MS));
  // No address in the metadata: these rows are not cleaned up the way sessions are.
  await tx.$executeRaw`INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at,metadata)
    VALUES(${id}::uuid,${userId}::uuid,${purpose},${hashToken(token)},${expires},${JSON.stringify(metadata)}::jsonb)`;
  const link = new URL('/auth/callback', appOrigin());
  link.searchParams.set('token', token);
  link.searchParams.set('purpose', purpose);
  return { id, link: link.toString() };
}
async function workspaceName(accountId: string): Promise<string> {
  const rows = await getAuthPrisma().$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${accountId}::uuid`;
  return rows[0]?.name ?? '';
}

/**
 * After the refused sign-in or switch was rolled back: emails the approval link. Never throws, so the caller's
 * answer is the same whether the email went out, failed or was held back by the limit.
 */
export async function startDeviceApproval(input: {
  userId: string;
  accountId: string;
  device: { token: string } | { id: string };
  client: Omit<SignInClient, 'deviceToken'>;
}): Promise<void> {
  const { userId, accountId, device, client } = input;
  try {
    await enforceAuthRateLimit('device-approve-email', userId, 5, 3600);
    const prepared = await getAuthPrisma().$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ email: string }[]>`
        SELECT email FROM auth_users WHERE id=${userId}::uuid AND disabled_at IS NULL FOR UPDATE`;
      if (!user) return null;
      type Row = { id: string; user_agent: string | null };
      // A device blocked earlier may ask again; it then counts as new, so its alert is owed again too.
      const [row] = 'token' in device
        ? await tx.$queryRaw<Row[]>`
            INSERT INTO auth_known_devices(user_id,device_hash,user_agent) VALUES(${userId}::uuid,${hashToken(device.token)},${client.userAgent})
            ON CONFLICT(user_id,device_hash) DO UPDATE SET user_agent=EXCLUDED.user_agent,last_seen_at=NOW(),blocked_at=NULL,
              alert_claimed_at=CASE WHEN auth_known_devices.blocked_at IS NULL THEN auth_known_devices.alert_claimed_at END
            RETURNING id,user_agent`
        : await tx.$queryRaw<Row[]>`
            UPDATE auth_known_devices SET last_seen_at=NOW() WHERE id=${device.id}::uuid AND user_id=${userId}::uuid AND blocked_at IS NULL
            RETURNING id,user_agent`;
      if (!row) return null;
      await pruneDevices(tx, userId);
      await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${userId}::uuid AND purpose='device_approve'
        AND consumed_at IS NULL AND metadata->>'deviceId'=${row.id}`;
      const metadata = { deviceId: row.id, accountId, country: client.country };
      return {
        email: user.email,
        deviceId: row.id,
        userAgent: row.user_agent,
        approve: await insertLink(tx, userId, 'device_approve', metadata),
        block: await insertLink(tx, userId, 'device_block', metadata),
      };
    });
    if (!prepared) return;
    await auditAfterCommit('auth.device_approval_requested', client.ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,'auth.device_approval_requested',${prepared.deviceId},'{}'::jsonb)`);
    const details: SignInDetails = {
      userAgent: prepared.userAgent, at: new Date(), ip: client.ip, country: client.country, workspace: await workspaceName(accountId),
    };
    await sendAuthEmail({
      from: process.env.AUTH_EMAIL_FROM,
      to: prepared.email,
      ...approveDeviceEmail(details, prepared.approve.link, prepared.block.link, await userEmailLocale(userId, accountId)),
    });
  } catch (error) {
    // A limit or a failed send is expected here; names only.
    console.error('[auth] device approval email not sent',
      error instanceof AuthError ? error.code : error instanceof Error ? error.name : 'unknown');
  }
}

/** Queued before the sign-in is answered. A failure never fails the sign-in: the alert stays owed and the next one queues it. */
export async function queueDeviceAlert(accountId: string, deviceId: string, sessionId: string): Promise<void> {
  try {
    const { enqueueJob } = await import('@/lib/jobs/queue');
    await enqueueJob(DEVICE_ALERT_JOB, { deviceId, sessionId }, { tenantId: accountId, dedupeKey: `device-alert:${deviceId}:${sessionId}` });
  } catch (error) {
    console.error('[auth] device alert not queued', error instanceof Error ? error.name : 'unknown');
  }
}

/** The email provably did not go out: the device is unclaimed and the job retries. */
export class DeviceAlertDeferredError extends Error {
  constructor() {
    super('Device alert email could not be sent yet');
    this.name = 'DeviceAlertDeferredError';
  }
}
export type AlertSender = (message: { to: string; subject: string; text: string }) => Promise<void>;
/**
 * The auth.device_alert_email job. The mail server is checked first: without an answer nothing is claimed and the
 * job retries. The device is claimed (alert_claimed_at) and committed before the email goes out; only a send the
 * server provably refused releases the claim. An unclear result (a lost connection included) is marked
 * alert_unclear_at and never sent again; its link keeps working, as the email may have arrived.
 * Over the daily limit the device stays unclaimed, so its alert is still owed at a later sign-in.
 */
export async function sendDeviceAlertEmail(
  accountId: string,
  payload: Record<string, unknown>,
  options: { send?: AlertSender; check?: () => Promise<void> } = {}
): Promise<'sent' | 'skipped' | 'unclear'> {
  const { deviceId, sessionId } = payload;
  if (typeof deviceId !== 'string' || typeof sessionId !== 'string' || !UUID.test(deviceId) || !UUID.test(sessionId))
    throw new Error('Invalid device alert job');
  // Left unclaimed while off or without SMTP: a later sign-in from this device queues it again.
  if (!loginDeviceAlertsEnabled() || !process.env.SMTP_URL || !process.env.AUTH_EMAIL_FROM) return 'skipped';
  // Read before the claim: a database error here must not cost the alert.
  const workspace = await workspaceName(accountId);
  const check = options.check ?? (options.send ? undefined : async () => {
    const transport = authEmailTransport();
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
  });
  try {
    await check?.();
  } catch (error) {
    const { mailErrorCode } = await import('@/lib/notifications/digest');
    console.error('[auth] device alert mail server check failed', { code: mailErrorCode(error) });
    throw new DeviceAlertDeferredError();
  }
  const claimedAt = new Date();
  const claim = await getAuthPrisma().$transaction(async (tx) => {
    // The user row first, as in sign-in, so the two cannot deadlock.
    const [user] = await tx.$queryRaw<{ id: string; email: string }[]>`
      SELECT u.id,u.email FROM auth_known_devices d JOIN auth_users u ON u.id=d.user_id
      WHERE d.id=${deviceId}::uuid AND u.disabled_at IS NULL FOR UPDATE OF u`;
    if (!user) return null;
    // Alerts of the last 24 hours are the live block links: one that did not go out was consumed.
    const [recent] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM auth_verifications WHERE user_id=${user.id}::uuid
      AND purpose='device_block' AND metadata->>'alert'='true' AND consumed_at IS NULL AND expires_at>NOW()`;
    if (recent.n >= MAX_ALERTS_PER_DAY) return null;
    const [device] = await tx.$queryRaw<{ user_agent: string | null }[]>`
      UPDATE auth_known_devices SET alert_claimed_at=${claimedAt}
      WHERE id=${deviceId}::uuid AND alert_claimed_at IS NULL AND blocked_at IS NULL RETURNING user_agent`;
    if (!device) return null;
    const [session] = await tx.$queryRaw<{ ip: string | null; country: string | null; created_at: Date }[]>`
      SELECT host(ip) AS ip,country,created_at FROM auth_sessions WHERE id=${sessionId}::uuid AND user_id=${user.id}::uuid`;
    const block = await insertLink(tx, user.id, 'device_block', { deviceId, accountId, country: session?.country ?? null, alert: true });
    return { user, device, session, block };
  });
  if (!claim) return 'skipped';
  const { user, device, session, block } = claim;
  const send: AlertSender = options.send ?? (async (message) => {
    const transport = authEmailTransport();
    try {
      await transport.sendMail({ from: process.env.AUTH_EMAIL_FROM, ...message });
    } finally {
      transport.close();
    }
  });
  const details: SignInDetails = {
    userAgent: device.user_agent, at: session?.created_at ?? claimedAt, ip: session?.ip ?? null, country: session?.country ?? null, workspace,
  };
  // userEmailLocale never throws. Only the send itself is judged below.
  const message = { to: user.email, ...newDeviceEmail(details, block.link, await userEmailLocale(user.id, accountId)) };
  try {
    await send(message);
    return 'sent';
  } catch (error) {
    const { isStagingRefusal, isUndelivered } = await import('@/lib/notifications/digest');
    const retry = isUndelivered(error);
    console.error('[auth] device alert email failed', { error: error instanceof Error ? error.name : 'unknown', retry });
    if (isStagingRefusal(error)) return 'skipped';
    if (!retry) {
      await getAuthPrisma().$executeRaw`UPDATE auth_known_devices SET alert_unclear_at=NOW() WHERE id=${deviceId}::uuid AND alert_claimed_at=${claimedAt}`;
      return 'unclear';
    }
    await getAuthPrisma().$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE id=${block.id}::uuid AND consumed_at IS NULL`;
      await tx.$executeRaw`UPDATE auth_known_devices SET alert_claimed_at=NULL WHERE id=${deviceId}::uuid AND alert_claimed_at=${claimedAt}`;
    });
    throw new DeviceAlertDeferredError();
  }
}

export type DeviceLinkStatus =
  | { valid: false }
  | { valid: true; action: 'approve' | 'block'; browser: string | null; os: string | null; country: string | null; requestedAt: string };
/** What an emailed link is for. Reads only: opening the link changes nothing. */
export async function deviceLinkStatus(token: string): Promise<DeviceLinkStatus> {
  const rows = await getAuthPrisma().$queryRaw<{ purpose: LinkPurpose; expires_at: Date; country: string | null; user_agent: string | null }[]>`
    SELECT v.purpose,v.expires_at,v.metadata->>'country' AS country,d.user_agent
    FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id
    JOIN auth_known_devices d ON d.id=(v.metadata->>'deviceId')::uuid AND d.user_id=v.user_id
    WHERE v.token_hash=${hashToken(token)} AND v.purpose IN ('device_approve','device_block')
      AND v.consumed_at IS NULL AND v.expires_at>NOW() AND u.disabled_at IS NULL`;
  const row = rows[0];
  if (!row) return { valid: false };
  const approve = row.purpose === 'device_approve';
  const { browser, os } = parseUserAgent(row.user_agent);
  return {
    valid: true,
    action: approve ? 'approve' : 'block',
    browser,
    os,
    country: row.country,
    requestedAt: new Date(row.expires_at.getTime() - (approve ? APPROVE_TTL_MS : BLOCK_TTL_MS)).toISOString(),
  };
}

type LinkRow = { id: string; user_id: string; metadata: { deviceId?: string; accountId?: string } };
const linkInvalid = () => new AuthError('This link is invalid or expired', 400, 'link_invalid');
async function lockLink(tx: AuthTransaction, token: string, purpose: LinkPurpose): Promise<LinkRow> {
  const rows = await tx.$queryRaw<LinkRow[]>`
    SELECT v.id,v.user_id,v.metadata FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id
    WHERE v.token_hash=${hashToken(token)} AND v.purpose=${purpose} AND v.consumed_at IS NULL AND v.expires_at>NOW()
      AND u.disabled_at IS NULL FOR UPDATE OF u,v`;
  if (!rows[0]) throw linkInvalid();
  return rows[0];
}
/** The emailed "approve" link, confirmed with a POST. Creates no session: the person signs in again on that device. */
export async function approveDevice(token: string, ip: string | null): Promise<void> {
  const link = await getAuthPrisma().$transaction(async (tx) => {
    const row = await lockLink(tx, token, 'device_approve');
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE id=${row.id}::uuid`;
    const updated = await tx.$executeRaw`UPDATE auth_known_devices SET approved_at=NOW(),alert_claimed_at=COALESCE(alert_claimed_at,NOW())
      WHERE id=${row.metadata.deviceId}::uuid AND user_id=${row.user_id}::uuid AND blocked_at IS NULL`;
    if (!updated) throw linkInvalid();
    return row;
  });
  await auditAfterCommit('auth.device_approved', ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT m.account_id,m.user_id,'auth.device_approved',${link.metadata.deviceId},'{}'::jsonb
    FROM account_memberships m WHERE m.user_id=${link.user_id}::uuid AND m.account_id=${link.metadata.accountId}::uuid`);
}
/**
 * "This wasn't me", confirmed with a POST: every session ends, the password stops working and pending links are
 * void. Returns a fresh one-hour reset token, so the person can choose a new password at once.
 */
export async function blockDevice(token: string, ip: string | null): Promise<string> {
  const passwordHash = await hashPassword(`Aa1!${randomToken()}`);
  const resetToken = randomToken();
  const userId = await getAuthPrisma().$transaction(async (tx) => {
    const row = await lockLink(tx, token, 'device_block');
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${row.user_id}::uuid
      AND purpose IN ('device_approve','device_block','reset','change_email') AND consumed_at IS NULL`;
    await tx.$executeRaw`UPDATE auth_known_devices SET blocked_at=NOW(),approved_at=NULL
      WHERE id=${row.metadata.deviceId}::uuid AND user_id=${row.user_id}::uuid`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${row.user_id}::uuid`;
    await tx.$executeRaw`UPDATE auth_users SET password_hash=${passwordHash} WHERE id=${row.user_id}::uuid`;
    await tx.$executeRaw`INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at)
      VALUES(${randomUUID()}::uuid,${row.user_id}::uuid,'reset',${hashToken(resetToken)},${new Date(Date.now() + 3600_000)})`;
    return row.user_id;
  });
  forgetCachedSessions({ userId });
  await auditAfterCommit('auth.device_blocked', ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT m.account_id,m.user_id,'auth.device_blocked',m.user_id::text,'{}'::jsonb
    FROM account_memberships m WHERE m.user_id=${userId}::uuid`);
  return resetToken;
}
/**
 * The owner who turns approval on keeps the device they did it from. False when this session has no device that can be
 * approved: one from before LOGIN_DEVICE_ALERTS_ENABLED, or a blocked device.
 */
export async function markDeviceApproved(sessionId: string): Promise<boolean> {
  const approved = await getAuthPrisma().$executeRaw`UPDATE auth_known_devices d SET approved_at=COALESCE(d.approved_at,NOW())
    FROM auth_sessions s WHERE s.id=${sessionId}::uuid AND d.id=s.device_id AND d.user_id=s.user_id AND d.blocked_at IS NULL`;
  return approved > 0;
}
