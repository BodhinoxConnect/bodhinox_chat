import { randomUUID } from 'node:crypto';
import { authEmailTransport as emailTransport, sendAuthEmail } from './email';
import {
  emailChangeConfirmEmail,
  emailChangeNoticeEmail,
  existingAccountEmail,
  verificationEmail,
} from './email-content';
import { getAuthPrisma } from '@/lib/db/prisma';
import { userEmailLocale } from './user-email-locale';
import {
  appOrigin,
  assertCsrf,
  assertOrigin,
  hashToken,
  randomToken,
} from './csrf';
import { signAccessToken } from './jwt';
import { hashPassword, verifyPassword } from './password';
import { AuthError, UnauthorizedError } from './errors';
import { type AuthContext } from './session';
import { forgetCachedSessions } from './session-cache';
import { checkMfa, mfaTransaction, sendCodeForError } from './mfa';
import { mfaPolicyFor } from './mfa-policy';
import { safeNextPath } from './callback';
import { storableUserAgent } from './user-agent';
import { requestIp, setAuditIp } from './request-ip';
import { auditAfterCommit } from './audit-after-commit';
import { loginDeviceAlertsEnabled } from './device-alerts-config';
import {
  decideDevice,
  DeviceApprovalRequiredError,
  queueDeviceAlert,
  startDeviceApproval,
  SwitchApprovalError,
  unapprovedDevice,
  type DeviceDecision,
  type SignInClient,
} from './device-trust';
import { accountsRefusingIp, IpNotAllowedError } from './ip-allowlist';
import { hashInviteToken, INVITE_TOKEN_PATTERN } from './invitations';
import { assignInitialPlan } from '@/lib/billing/new-workspace-plan';
import { seedOwnerAlertPreferences } from '@/lib/notifications/all-chats';
import { insertAccountWithSlug } from '@/lib/account/account-slug';
import { normalizeWorkspaceName } from '@/lib/account/workspaces';
import { sendWorkspaceWelcome } from '@/lib/account/welcome-email';
import { SESSION_LIFETIME_MS, sessionEndSql, tokenSessionEnd, tokenSessionSlidingEnabled } from './session-lifetime';

export { SESSION_LIFETIME_MS };
type AuthDatabase = ReturnType<typeof getAuthPrisma>;
export type AuthTransaction = Pick<AuthDatabase, '$queryRaw' | '$executeRaw'>;
type Identity = {
  id: string;
  email: string;
  full_name: string;
  password_hash: string;
  email_verified_at: Date | null;
  disabled_at: Date | null;
};
export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  expiresAt: Date;
}
/** A newly created session: sign-in returns its id (refresh rotation keeps the same session). */
export type NewSession = IssuedSession & {
  sessionId: string;
  /** v1.4-p: for the browser's device cookie; only while LOGIN_DEVICE_ALERTS_ENABLED is on. */
  deviceToken?: string;
  /** v1.4-q: may only set up two-step login, which this workspace requires. */
  enrollmentOnly: boolean;
};
function normalizeEmail(email: string): string {
  const normalized =
    typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized))
    throw new AuthError('Enter a valid email', 400);
  return normalized;
}
// 10 attempts per identity per 15 minutes. The Playwright suite clears auth_rate_limits in its
// isolated test database before each sign-in (e2e/fixtures.ts), so it never needs a higher limit.
export async function enforceAuthRateLimit(
  action: string,
  identity: string,
  maximum = 10,
  windowSeconds = 900,
  db: Pick<AuthTransaction, '$queryRaw'> = getAuthPrisma()
): Promise<void> {
  const key = hashToken(`${action}:${identity.trim().toLowerCase()}`);
  const rows = await db.$queryRaw<{ attempts: number }[]>`
    INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES(${key},1,NOW()+${windowSeconds}*INTERVAL '1 second')
    ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN auth_rate_limits.reset_at<=NOW() THEN 1 ELSE auth_rate_limits.attempts+1 END,
      reset_at=CASE WHEN auth_rate_limits.reset_at<=NOW() THEN NOW()+${windowSeconds}*INTERVAL '1 second' ELSE auth_rate_limits.reset_at END
    RETURNING attempts`;
  if (rows[0].attempts > maximum)
    throw new AuthError(
      'Too many attempts. Try again later.',
      429,
      'rate_limited'
    );
}
export type AuthRateLimit = [action: string, identity: string, maximum: number, windowSeconds: number];
/**
 * Several limits as one: a try that any of them refuses counts towards none of them. Resolves to the one that refused, or null. The counters stay
 * locked until all are counted, so give them in the same order everywhere, the most shared one last.
 */
export async function takeAuthRateLimits(limits: AuthRateLimit[]): Promise<AuthRateLimit | null> {
  let at: AuthRateLimit | null = null;
  try {
    await getAuthPrisma().$transaction(async (tx) => {
      for (at of limits) await enforceAuthRateLimit(...at, tx);
    });
    return null;
  } catch (error) {
    if (error instanceof AuthError && error.code === 'rate_limited') return at;
    throw error;
  }
}
/** Undoes takeAuthRateLimits for a try that surely sent nothing: one less on each counter whose window still runs. In the same order, as it locks them too. */
export async function giveBackAuthRateLimits(limits: AuthRateLimit[]): Promise<void> {
  await getAuthPrisma().$transaction(async (tx) => {
    for (const [action, identity] of limits)
      await tx.$executeRaw`UPDATE auth_rate_limits SET attempts=attempts-1 WHERE key=${hashToken(`${action}:${identity.trim().toLowerCase()}`)} AND attempts>0 AND reset_at>NOW()`;
  });
}
async function sendVerification(
  email: string,
  token: string,
  purpose: 'verify' | 'reset',
  next = '/dashboard',
  /** The known member's id: the email is in their language. */
  userId?: string
) {
  const link = new URL('/auth/callback', appOrigin());
  link.searchParams.set('token', token);
  link.searchParams.set('purpose', purpose);
  link.searchParams.set('next', safeNextPath(next));
  await sendAuthEmail({
    from: process.env.AUTH_EMAIL_FROM,
    to: email,
    ...verificationEmail(purpose, link.toString(), userId ? await userEmailLocale(userId) : undefined),
  });
}
async function createVerification(
  userId: string,
  purpose: 'verify' | 'reset',
  metadata: Record<string, string> = {}
): Promise<string> {
  const token = randomToken(),
    id = randomUUID();
  const expires = new Date(
    Date.now() + (purpose === 'reset' ? 3600_000 : 86400_000)
  );
  await getAuthPrisma().$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM auth_users WHERE id=${userId}::uuid FOR UPDATE`;
    // Verify links stay valid side by side: each carries the password of the signup that asked
    // for it, and the inbox owner picks theirs by typing it (verifyEmailToken). Consuming them
    // here would let a later signup by someone else void the real owner's pending link.
    if (purpose !== 'verify')
      await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${userId}::uuid AND purpose=${purpose} AND consumed_at IS NULL`;
    await tx.$executeRaw`INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at,metadata) VALUES(${id}::uuid,${userId}::uuid,${purpose},${hashToken(token)},${expires},${JSON.stringify(metadata)}::jsonb)`;
  });
  return token;
}
/**
 * The terms version new sign-ups must accept (TERMS_VERSION), or null when unset: then signup
 * behaves exactly as before and nothing is stored.
 */
export function currentTermsVersion(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.TERMS_VERSION?.trim();
  return value ? value.slice(0, 40) : null;
}
/** Refuses a signup that did not accept the current terms version (only while TERMS_VERSION is set). */
export function assertTermsAccepted(accepted: string | null | undefined, env: Record<string, string | undefined> = process.env): string | null {
  const current = currentTermsVersion(env);
  if (current && accepted !== current)
    throw new AuthError('Accept the terms of service to create an account', 400, 'terms_required');
  return current;
}
export const INVITE_ROLES = ['admin', 'agent', 'viewer'] as const;
export function inviteUnavailable(): AuthError {
  return new AuthError(
    'This invitation link is no longer valid. Ask for a new link or sign up without it.',
    410,
    'invite_unavailable'
  );
}
type LockedInvite = { id: string; account_id: string; role: string };
/** Locks an open invitation by token for the rest of the transaction, or refuses it. */
export async function lockOpenInvitation(
  tx: AuthTransaction,
  token: string
): Promise<LockedInvite> {
  if (!INVITE_TOKEN_PATTERN.test(token)) throw inviteUnavailable();
  const invite = await lockInvitationByHash(tx, hashInviteToken(token));
  if (!invite) throw inviteUnavailable();
  return invite;
}
async function lockInvitationByHash(
  tx: AuthTransaction,
  tokenHash: string
): Promise<LockedInvite | null> {
  const rows = await tx.$queryRaw<LockedInvite[]>`
    SELECT id,account_id,role FROM account_invitations
    WHERE token_hash=${tokenHash} AND accepted_at IS NULL AND expires_at>NOW() FOR UPDATE`;
  const invite = rows[0];
  if (!invite || !(INVITE_ROLES as readonly string[]).includes(invite.role)) return null;
  // A workspace whose deletion was requested takes no new members.
  const [closing] = await tx.$queryRaw<{ closing: boolean }[]>`SELECT auth_workspace_closing(${invite.account_id}::uuid) AS closing`;
  return closing?.closing ? null : invite;
}
/**
 * Joins an identity to the invited workspace with the invitation's role instead of creating a
 * personal workspace (email signup at verification, Google signup), and marks it redeemed.
 */
export async function joinInvitedWorkspace(
  tx: AuthTransaction,
  invite: LockedInvite,
  user: { id: string; fullName: string; email: string },
  via: 'verify' | 'google' = 'verify'
): Promise<void> {
  await tx.$executeRaw`INSERT INTO account_memberships(id,account_id,user_id,role) VALUES(${randomUUID()}::uuid,${invite.account_id}::uuid,${user.id}::uuid,${invite.role})
    ON CONFLICT(account_id,user_id) DO NOTHING`;
  await tx.$executeRaw`INSERT INTO profiles(id,user_id,full_name,email,account_id,account_role) VALUES(${randomUUID()}::uuid,${user.id}::uuid,${user.fullName},${user.email},${invite.account_id}::uuid,${invite.role})
    ON CONFLICT(user_id) DO NOTHING`;
  await tx.$executeRaw`UPDATE account_invitations SET accepted_at=NOW(),accepted_by_user_id=${user.id}::uuid WHERE id=${invite.id}::uuid`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${invite.account_id}::uuid,${user.id}::uuid,'invitation.redeemed',${invite.id},${JSON.stringify({ role: invite.role, via })}::jsonb)`;
}
/** Creates the user's own workspace (email signup, and sign-in with no membership left): the business name given at signup, else "<name>'s workspace". */
async function createPersonalWorkspace(
  tx: AuthTransaction,
  user: { id: string; fullName: string; email: string },
  workspaceName?: string
): Promise<string> {
  const accountId = randomUUID();
  await tx.$executeRaw`SELECT set_config('app.user_id',${user.id},true),set_config('app.account_id',${accountId},true),set_config('app.account_role','owner',true)`;
  await insertAccountWithSlug(tx, { id: accountId, name: workspaceName ?? `${user.fullName}'s workspace`, ownerUserId: user.id });
  await tx.$executeRaw`INSERT INTO account_memberships(id,account_id,user_id,role) VALUES(${randomUUID()}::uuid,${accountId}::uuid,${user.id}::uuid,'owner')`;
  await tx.$executeRaw`INSERT INTO profiles(id,user_id,full_name,email,account_id,account_role) VALUES(${randomUUID()}::uuid,${user.id}::uuid,${user.fullName},${user.email},${accountId}::uuid,'owner')
    ON CONFLICT(user_id) DO NOTHING`;
  // NEW_WORKSPACE_PLAN, else a one-per-person trial or the lowest plan (never the unrestricted default).
  await assignInitialPlan(tx, accountId, user.id);
  await seedOwnerAlertPreferences(tx, accountId, user.id);
  return accountId;
}
export async function signup(input: {
  email: string;
  password: string;
  fullName?: string;
  /** The business name: names the new workspace. Ignored with an invite. */
  workspaceName?: string;
  next?: string;
  /** Invitation link token: join that workspace instead of creating one. */
  invite?: string;
  /** The terms version the person accepted; required to equal TERMS_VERSION while that is set. */
  termsVersion?: string;
},
  /** Called once every check that says nothing about the address has passed, before it is looked up. */
  onChecked?: () => void
): Promise<void> {
  const email = normalizeEmail(input.email);
  const terms = assertTermsAccepted(input.termsVersion);
  await enforceAuthRateLimit('signup', email, 5, 3600);
  emailTransport(); // Reject before creating an identity when delivery is not configured.
  const passwordHash = await hashPassword(input.password);
  const fullName = (input.fullName ?? '').trim().slice(0, 200);
  if (!fullName) throw new AuthError('Enter your name', 400);
  const invite = input.invite;
  // Optional for API callers and older forms; an invited person joins a workspace that already has a name.
  const workspaceName = invite || !input.workspaceName?.trim() ? undefined : normalizeWorkspaceName(input.workspaceName);
  if (workspaceName === null) throw new AuthError('Enter a business name of up to 100 characters', 400);
  if (invite !== undefined && !INVITE_TOKEN_PATTERN.test(invite))
    throw inviteUnavailable();
  onChecked?.();
  const userId = randomUUID();
  const user = await getAuthPrisma().$transaction(async (tx) => {
    // Check the invitation before touching auth_users, so a dead link gets the same 410 whether
    // or not the email is registered (no enumeration). It is redeemed only at email verification.
    if (invite) await lockOpenInvitation(tx, invite);
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO auth_users(id,email,full_name,password_hash,terms_version,terms_accepted_at)
      VALUES(${userId}::uuid,${email},${fullName},${passwordHash},${terms},${terms ? new Date() : null}::timestamptz)
      ON CONFLICT(email) DO NOTHING RETURNING id`;
    // A failed delivery must not strand a pending signup. Reissue proof without exposing whether
    // a verified account exists. The password stays out of auth_users here: it rides on the new
    // verify link and is applied only when the inbox owner verifies by typing it (account
    // pre-hijack: an unverified row may have been created by someone else).
    if (!inserted[0]) {
      const existing = await tx.$queryRaw<{ id: string; verified: boolean }[]>`
        SELECT id, email_verified_at IS NOT NULL AS verified
        FROM auth_users WHERE email=${email} AND disabled_at IS NULL`;
      return existing[0] ? { ...existing[0] } : null;
    }
    // Invited people get no personal owner workspace: verifying the email joins the invited one.
    if (!invite)
      await createPersonalWorkspace(tx, { id: userId, fullName, email }, workspaceName);
    return { ...inserted[0], verified: false };
  });
  if (user?.verified) {
    // Same response as a new signup, so the form never reveals which emails are registered;
    // the owner of the address still learns why no verification link arrived.
    const signIn = new URL('/login', appOrigin());
    const join = invite
      ? new URL(`/join/${encodeURIComponent(invite)}`, appOrigin()).toString()
      : undefined;
    await sendAuthEmail({
      from: process.env.AUTH_EMAIL_FROM,
      to: email,
      ...existingAccountEmail(signIn.toString(), join, await userEmailLocale(user.id)),
    });
  } else if (user)
    await sendVerification(
      email,
      // The verification carries this signup's password hash, name and terms, plus the invitation
      // (hash only); verifyEmailToken applies them once the email owner proves the password.
      await createVerification(user.id, 'verify', {
        passwordHash,
        fullName,
        ...(terms ? { termsVersion: terms } : {}),
        ...(invite ? { inviteTokenHash: hashInviteToken(invite) } : {}),
      }),
      'verify',
      invite ? '/dashboard' : input.next
    );
}
let dummyPasswordHash: Promise<string> | undefined;
export async function login(input: {
  email: string;
  password: string;
  mfaCode?: string;
  accountId?: string;
}, options: Pick<IssueSessionOptions, 'userAgent' | 'ip' | 'client' | 'clientMode'> = {}): Promise<NewSession> {
  const email = normalizeEmail(input.email);
  await enforceAuthRateLimit('login', email);
  const users = await getAuthPrisma().$queryRaw<
    Identity[]
  >`SELECT * FROM auth_users WHERE email=${email}`;
  const user = users[0];
  dummyPasswordHash ??= hashPassword(`Aa1!${randomToken()}`);
  const valid = await verifyPassword(
    user?.password_hash ?? (await dummyPasswordHash),
    input.password
  );
  if (!user || !valid || user.disabled_at)
    throw new UnauthorizedError('Invalid email or password');
  if (!user.email_verified_at)
    throw new AuthError(
      'Verify your email before signing in',
      403,
      'email_unverified'
    );
  return issueSession(user.id, {
    method: 'password',
    accountId: input.accountId,
    mfaCode: input.mfaCode,
    userAgent: options.userAgent,
    ip: options.ip,
    client: options.client,
    clientMode: options.clientMode,
    auditAction: 'auth.sign_in',
    expectedPasswordHash: user.password_hash,
  });
}
export type SignInMethod = 'password' | 'google';
export interface IssueSessionOptions {
  method: SignInMethod;
  mfaCode?: string;
  userAgent?: string | null;
  /** The caller's address, for the audit rows. */
  ip?: string | null;
  /** v1.4-p: the browser signing in (signInClient), for new-device alerts and approval. Ignored while the switch is off. */
  client?: SignInClient;
  /** token-login only: the session may live longer while it is used (session-lifetime.ts). Unset: a website session. */
  clientMode?: 'token';
  /** Pick this membership instead of the last-used (else oldest) one. */
  accountId?: string;
  /** Password sign-in: refuse when the password changed after it was verified. */
  expectedPasswordHash?: string;
  /** Written to audit_logs with the new session id: with the session for Google, best effort after it for a password. */
  auditAction?: string;
  /** Errors for a user that cannot sign in and for a user without the membership. */
  refuseUser?: () => Error;
  refuseWorkspace?: () => Error;
}
/**
 * Best effort: one row per action, person and workspace every 15 minutes, so guessing cannot flood the log.
 * Never replaces the caller's error.
 */
const REFUSED_SIGN_INS = {
  'auth.mfa_failed': { limit: 'mfa-failed-audit', what: 'failed second step' },
  'auth.ip_refused': { limit: 'ip-refused-audit', what: 'refused address' },
} as const;
async function recordRefusedSignIn(
  action: keyof typeof REFUSED_SIGN_INS,
  userId: string,
  accountId: string,
  ip: string | null | undefined
): Promise<void> {
  try {
    // The identity role cannot read audit_logs, so the durable limiter is the throttle (it throws past 1).
    await enforceAuthRateLimit(REFUSED_SIGN_INS[action].limit, `${userId}:${accountId}`, 1, 900);
    await getAuthPrisma().$transaction(async (tx) => {
      await setAuditIp(tx, ip);
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${accountId}::uuid,${userId}::uuid,${action},${userId},'{}'::jsonb)`;
    });
  } catch (error) {
    if (!(error instanceof AuthError))
      console.error(`[auth] ${REFUSED_SIGN_INS[action].what} not recorded`, error instanceof Error ? error.name : 'unknown');
  }
}
/** Locks the user, picks the membership, enforces MFA and creates the session (password and Google sign-in). */
export async function issueSession(
  userId: string,
  options: IssueSessionOptions
): Promise<NewSession> {
  const sessionId = randomUUID(),
    refreshToken = randomToken(),
    csrfToken = randomToken();
  let expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);
  let enrollmentOnly = false;
  let chosenAccountId: string | undefined;
  const client = loginDeviceAlertsEnabled() ? options.client : undefined;
  let device = undefined as DeviceDecision | undefined;
  const accountId = await mfaTransaction(async (tx): Promise<string | null> => {
    const locked = await tx.$queryRaw<
      Identity[]
    >`SELECT * FROM auth_users WHERE id=${userId}::uuid FOR UPDATE`;
    if (
      !locked[0] ||
      locked[0].disabled_at ||
      !locked[0].email_verified_at ||
      (options.expectedPasswordHash !== undefined &&
        locked[0].password_hash !== options.expectedPasswordHash)
    )
      throw options.refuseUser?.() ?? new UnauthorizedError('Sign in again');
    // Without a requested workspace, return to the one the latest session ended in (a tenant
    // switch moves the session), while the person is still a member; else the oldest membership.
    const memberships = await tx.$queryRaw<
      { account_id: string }[]
    >`SELECT m.account_id FROM account_memberships m
      LEFT JOIN LATERAL (SELECT s.account_id FROM auth_sessions s WHERE s.user_id=${userId}::uuid
        ORDER BY s.created_at DESC LIMIT 1) last ON last.account_id=m.account_id
      WHERE m.user_id=${userId}::uuid ORDER BY (last.account_id IS NULL), m.created_at`;
    // A verified identity with no membership left (removed from its only workspace, or its
    // invitation was used up before it verified) gets a personal workspace instead of a lockout.
    if (!memberships[0] && !options.accountId)
      memberships.push({
        account_id: await createPersonalWorkspace(tx, {
          id: userId,
          fullName: locked[0].full_name,
          email: locked[0].email,
        }),
      });
    // v1.4-s: without a requested workspace, skip the ones that refuse this address.
    const refused = await accountsRefusingIp(tx, memberships.map((m) => m.account_id), options.ip ?? null);
    const membership = options.accountId
      ? memberships.find((m) => m.account_id === options.accountId)
      : (memberships.find((m) => !refused.has(m.account_id)) ?? memberships[0]);
    if (!membership)
      throw options.refuseWorkspace?.() ?? new AuthError('No workspace membership', 403);
    chosenAccountId = membership.account_id;
    const mfaVerified = await checkMfa(tx, userId, options.mfaCode);
    // Commits, so the code that was right is used up; nothing else is written before this. Thrown below.
    if (refused.has(membership.account_id)) return null;
    // Two-step login required here but not set up: the session ends with the grace, or may only set it up.
    const policy = await mfaPolicyFor(tx, userId, membership.account_id);
    enrollmentOnly = policy.enrollmentOnly;
    if (options.clientMode === 'token' && tokenSessionSlidingEnabled())
      expiresAt = tokenSessionEnd({ createdAt: new Date(), endsAt: expiresAt }, policy);
    if (policy.dueAt && policy.dueAt < expiresAt) expiresAt = policy.dueAt;
    // Refuses (and rolls back) when this workspace wants the browser approved first.
    if (client) device = await decideDevice(tx, { userId, accountId: membership.account_id, client });
    await tx.$executeRaw`INSERT INTO auth_sessions(id,user_id,account_id,csrf_hash,expires_at,mfa_verified_at,user_agent,sign_in_method,enrollment_only,client_mode)
      VALUES(${sessionId}::uuid,${userId}::uuid,${membership.account_id}::uuid,${hashToken(csrfToken)},${expiresAt},${mfaVerified ? new Date() : null},${storableUserAgent(options.userAgent)},${options.method},${enrollmentOnly},${options.clientMode ?? null})`;
    if (client && device)
      await tx.$executeRaw`UPDATE auth_sessions SET ip=${client.ip}::inet,country=${client.country},device_id=${device.deviceId}::uuid WHERE id=${sessionId}::uuid`;
    await tx.$executeRaw`INSERT INTO auth_refresh_tokens(id,session_id,token_hash,expires_at) VALUES(${randomUUID()}::uuid,${sessionId}::uuid,${hashToken(refreshToken)},${expiresAt})`;
    if (options.auditAction && options.method === 'google') {
      await setAuditIp(tx, options.ip);
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${membership.account_id}::uuid,${userId}::uuid,${options.auditAction},${sessionId},'{}'::jsonb)`;
    }
    return membership.account_id;
  }).then((id) => {
    if (!id) throw new IpNotAllowedError();
    return id;
  }).catch(async (error: unknown) => {
    if (chosenAccountId && error instanceof AuthError && error.code === 'mfa_invalid')
      await recordRefusedSignIn('auth.mfa_failed', userId, chosenAccountId, options.ip);
    if (chosenAccountId && error instanceof IpNotAllowedError)
      await recordRefusedSignIn('auth.ip_refused', userId, chosenAccountId, options.ip);
    await sendCodeForError(error, chosenAccountId);
    if (chosenAccountId && client && error instanceof DeviceApprovalRequiredError)
      await startDeviceApproval({ userId, accountId: chosenAccountId, device: { token: error.deviceToken }, client });
    throw error;
  });
  if (options.auditAction && options.method === 'password')
    await auditAfterCommit(options.auditAction, options.ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,${options.auditAction},${sessionId},'{}'::jsonb)`);
  if (device?.alert) await queueDeviceAlert(accountId, device.deviceId, sessionId);
  return {
    accessToken: await signAccessToken({ userId, accountId, sessionId }),
    refreshToken,
    csrfToken,
    expiresAt,
    sessionId,
    enrollmentOnly,
    ...(device ? { deviceToken: device.deviceToken } : {}),
  };
}
export async function rotateRefreshToken(
  token: string,
  request: Request,
  tokenClient = false
): Promise<IssuedSession> {
  if (!tokenClient) assertOrigin(request);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new UnauthorizedError();
  const refreshToken = randomToken(),
    replacementId = randomUUID();
  const result = await getAuthPrisma().$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      {
        id: string;
        session_id: string;
        consumed_at: Date | null;
        expires_at: Date;
        user_id: string;
        account_id: string;
        csrf_hash: string;
        revoked_at: Date | null;
        session_expires_at: Date;
        stored_expires_at: Date;
        session_created_at: Date;
        client_mode: string | null;
      }[]
    >`
      SELECT r.id,r.session_id,r.consumed_at,r.expires_at,s.user_id,s.account_id,s.csrf_hash,s.revoked_at,
        ${sessionEndSql()} AS session_expires_at,s.expires_at AS stored_expires_at,s.created_at AS session_created_at,s.client_mode
      FROM auth_refresh_tokens r JOIN auth_sessions s ON s.id=r.session_id WHERE r.token_hash=${hashToken(token)} FOR UPDATE OF s,r`;
    const row = rows[0];
    if (!row) return null;
    assertCsrf(request, row.csrf_hash);
    if (row.consumed_at) {
      // Return the failure after commit: throwing here would roll back this revocation.
      await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE id=${row.session_id}::uuid`;
      forgetCachedSessions({ sessionId: row.session_id });
      await setAuditIp(tx, requestIp(request));
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${row.account_id}::uuid,${row.user_id}::uuid,'auth.refresh_reuse',${row.session_id},'{}'::jsonb)`;
      return null;
    }
    const setEnd = (end: Date) => tx.$executeRaw`UPDATE auth_sessions SET expires_at=${end} WHERE id=${row.session_id}::uuid`;
    // Renewed while TOKEN_SESSION_SLIDING_ENABLED was on: the 7 days it has now stay, also if the switch comes back on.
    if (row.stored_expires_at > row.session_expires_at) await setEnd(row.session_expires_at);
    if (
      row.revoked_at ||
      row.expires_at <= new Date() ||
      row.session_expires_at <= new Date()
    )
      return null;
    const identity = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id FROM auth_users u JOIN account_memberships m ON m.user_id=u.id AND m.account_id=${row.account_id}::uuid
      WHERE u.id=${row.user_id}::uuid AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
        AND (NOT EXISTS(SELECT 1 FROM auth_mfa_factors f WHERE f.user_id=u.id AND f.verified_at IS NOT NULL)
          OR EXISTS(SELECT 1 FROM auth_sessions s WHERE s.id=${row.session_id}::uuid AND s.mfa_verified_at IS NOT NULL))`;
    if (!identity[0]) return null;
    // Before anything is consumed: the same token still works from an allowed address.
    if ((await accountsRefusingIp(tx, [row.account_id], requestIp(request))).size) throw new IpNotAllowedError();
    // Only a session from token-login, renewed as one: a website session can never be made longer here.
    if (tokenClient && row.client_mode === 'token' && tokenSessionSlidingEnabled()) {
      row.session_expires_at = tokenSessionEnd({ createdAt: row.session_created_at, endsAt: row.session_expires_at },
        await mfaPolicyFor(tx, row.user_id, row.account_id));
      await setEnd(row.session_expires_at);
      if (row.session_expires_at <= new Date()) {
        forgetCachedSessions({ sessionId: row.session_id });
        return null;
      }
    }
    await tx.$executeRaw`INSERT INTO auth_refresh_tokens(id,session_id,token_hash,expires_at) VALUES(${replacementId}::uuid,${row.session_id}::uuid,${hashToken(refreshToken)},${row.session_expires_at})`;
    await tx.$executeRaw`UPDATE auth_refresh_tokens SET consumed_at=NOW(),replacement_id=${replacementId}::uuid WHERE id=${row.id}::uuid`;
    return row;
  });
  if (!result) throw new UnauthorizedError('Session expired. Sign in again.');
  return {
    accessToken: await signAccessToken({
      userId: result.user_id,
      accountId: result.account_id,
      sessionId: result.session_id,
    }),
    refreshToken,
    csrfToken: request.headers.get('x-csrf-token')!,
    expiresAt: result.session_expires_at,
  };
}
/** Whose session an unused refresh token renews, for the per-member limit. Null for a used one: that must reach the reuse check. */
export async function refreshTokenMember(token: string): Promise<string | null> {
  const rows = await getAuthPrisma().$queryRaw<{ user_id: string }[]>`
    SELECT s.user_id FROM auth_refresh_tokens r JOIN auth_sessions s ON s.id=r.session_id
    WHERE r.token_hash=${hashToken(token)} AND r.consumed_at IS NULL AND s.revoked_at IS NULL`;
  return rows[0]?.user_id ?? null;
}
export async function switchTenant(
  context: AuthContext,
  accountId: string,
  ip?: string | null
): Promise<{ accessToken: string; expiresAt: Date }> {
  const expiresAt = await getAuthPrisma().$transaction(async (tx) => {
    const sessions = await tx.$queryRaw<
      { expires_at: Date }[]
    >`SELECT ${sessionEndSql()} AS expires_at FROM auth_sessions s WHERE s.id=${context.sessionId}::uuid
      AND s.user_id=${context.userId}::uuid AND s.account_id=${context.accountId}::uuid AND s.revoked_at IS NULL AND ${sessionEndSql()}>NOW() FOR UPDATE`;
    if (!sessions[0]) throw new UnauthorizedError();
    const memberships = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${context.userId}::uuid`;
    if (!memberships[0])
      throw new AuthError('No membership in the selected workspace', 403);
    if ((await accountsRefusingIp(tx, [accountId], ip ?? null)).size) throw new IpNotAllowedError();
    const unapproved = accountId === context.accountId ? undefined : await unapprovedDevice(tx, context.sessionId, accountId);
    if (unapproved) throw new SwitchApprovalError(unapproved.deviceId);
    const policy = await mfaPolicyFor(tx, context.userId, accountId);
    if (policy.enrollmentOnly)
      throw new AuthError('This workspace requires two-step login. Set it up, then switch.', 403, 'mfa_enrollment_required');
    await tx.$executeRaw`UPDATE auth_sessions SET account_id=${accountId}::uuid WHERE id=${context.sessionId}::uuid`;
    const capped = policy.dueAt && policy.dueAt < sessions[0].expires_at ? policy.dueAt : null;
    if (capped) await tx.$executeRaw`UPDATE auth_sessions SET expires_at=${capped} WHERE id=${context.sessionId}::uuid`;
    forgetCachedSessions({ sessionId: context.sessionId });
    await setAuditIp(tx, ip);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${context.userId}::uuid,'auth.tenant_switch',${context.sessionId},'{}'::jsonb)`;
    return capped ?? sessions[0].expires_at;
  }).catch(async (error: unknown) => {
    if (error instanceof SwitchApprovalError && error.deviceId)
      await startDeviceApproval({ userId: context.userId, accountId, device: { id: error.deviceId },
        client: { userAgent: null, ip: ip ?? null, country: null } });
    if (error instanceof IpNotAllowedError) await recordRefusedSignIn('auth.ip_refused', context.userId, accountId, ip);
    throw error;
  });
  return {
    accessToken: await signAccessToken({
      userId: context.userId,
      accountId,
      sessionId: context.sessionId,
    }),
    expiresAt,
  };
}
export async function revokeSessions(
  context: AuthContext,
  all = false,
  ip?: string | null
): Promise<void> {
  // Only sessions still open, so the count in the audit row is what this call ended. Committed before the audit.
  const count = all
    ? await getAuthPrisma().$executeRaw`UPDATE auth_sessions SET revoked_at=NOW() WHERE user_id=${context.userId}::uuid AND revoked_at IS NULL`
    : await getAuthPrisma().$executeRaw`UPDATE auth_sessions SET revoked_at=NOW() WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid AND revoked_at IS NULL`;
  forgetCachedSessions(all ? { userId: context.userId } : { sessionId: context.sessionId });
  if (!count) return;
  const action = all ? 'auth.sessions_revoked' : 'auth.sign_out';
  await auditAfterCommit(action, ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${context.accountId}::uuid,${context.userId}::uuid,${action},${context.sessionId},${JSON.stringify(all ? { count } : {})}::jsonb)`);
}
export async function requestEmail(input: {
  email: string;
  purpose: 'reset' | 'verify';
  next?: string;
},
  /** As in signup(). */
  onChecked?: () => void
): Promise<void> {
  const email = normalizeEmail(input.email);
  await enforceAuthRateLimit(input.purpose, email, 5, 3600);
  emailTransport();
  onChecked?.();
  const users = await getAuthPrisma().$queryRaw<
    Identity[]
  >`SELECT * FROM auth_users WHERE email=${email} AND disabled_at IS NULL`;
  const user = users[0];
  if (
    !user ||
    (input.purpose === 'verify' && user.email_verified_at) ||
    (input.purpose === 'reset' && !user.email_verified_at)
  )
    return;
  await sendVerification(
    email,
    await createVerification(user.id, input.purpose),
    input.purpose,
    input.next,
    user.id
  );
}
export async function requestEmailChange(
  context: AuthContext,
  newAddress: string,
  currentPassword: string,
  mfaCode?: string
): Promise<void> {
  const newEmail = normalizeEmail(newAddress);
  await enforceAuthRateLimit('email-change', context.userId, 5, 3600);
  emailTransport();
  const token = randomToken();
  const oldEmail = await mfaTransaction(async (tx) => {
    const users = await tx.$queryRaw<
      Identity[]
    >`SELECT * FROM auth_users WHERE id=${context.userId}::uuid AND disabled_at IS NULL FOR UPDATE`;
    const user = users[0];
    if (!user || !(await verifyPassword(user.password_hash, currentPassword)))
      throw new AuthError(
        'Current password is incorrect',
        401,
        'current_password_invalid'
      );
    await checkMfa(tx, context.userId, mfaCode);
    if (newEmail === user.email) return null;
    const existing = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM auth_users WHERE email=${newEmail}`;
    if (existing[0])
      throw new AuthError('Unable to use that email address', 400);
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${context.userId}::uuid AND purpose='change_email' AND consumed_at IS NULL`;
    await tx.$executeRaw`INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at,metadata)
      VALUES(${randomUUID()}::uuid,${context.userId}::uuid,'change_email',${hashToken(token)},${new Date(Date.now() + 3600000)},${JSON.stringify({ newEmail, oldEmail: user.email })}::jsonb)`;
    return user.email;
  });
  if (!oldEmail) return;
  const locale = await userEmailLocale(context.userId, context.accountId);
  const link = new URL('/auth/callback', appOrigin());
  link.searchParams.set('token', token);
  link.searchParams.set('purpose', 'change_email');
  await sendAuthEmail({
    from: process.env.AUTH_EMAIL_FROM,
    to: newEmail,
    ...emailChangeConfirmEmail(link.toString(), locale),
  });
  await emailTransport().sendMail({
    from: process.env.AUTH_EMAIL_FROM,
    to: oldEmail,
    ...emailChangeNoticeEmail(newEmail, locale),
  });
}
export async function confirmEmailChange(token: string): Promise<void> {
  const success = await getAuthPrisma().$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      {
        id: string;
        user_id: string;
        email: string;
        metadata: { newEmail?: string; oldEmail?: string };
      }[]
    >`
      SELECT v.id,v.user_id,v.metadata,u.email FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id
      WHERE v.token_hash=${hashToken(token)} AND v.purpose='change_email' AND v.consumed_at IS NULL AND v.expires_at>NOW() AND u.disabled_at IS NULL FOR UPDATE OF u,v`;
    const row = rows[0];
    if (!row || !row.metadata.newEmail || row.metadata.oldEmail !== row.email)
      return false;
    const newEmail = normalizeEmail(row.metadata.newEmail);
    await tx.$executeRaw`UPDATE auth_users SET email=${newEmail},email_verified_at=NOW() WHERE id=${row.user_id}::uuid`;
    await tx.$executeRaw`UPDATE profiles SET email=${newEmail},updated_at=NOW() WHERE user_id=${row.user_id}::uuid`;
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${row.user_id}::uuid AND consumed_at IS NULL`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${row.user_id}::uuid`;
    forgetCachedSessions({ userId: row.user_id });
    await tx.$executeRaw`INSERT INTO audit_logs(user_id,action,resource_id,metadata) VALUES(${row.user_id}::uuid,'auth.email_changed',${row.id},'{}'::jsonb)`;
    return true;
  });
  if (!success)
    throw new AuthError('This link is invalid or expired', 400, 'link_invalid');
}
export type VerifyMetadata = {
  inviteTokenHash?: unknown;
  passwordHash?: unknown;
  fullName?: unknown;
  termsVersion?: unknown;
};
/** Most pending signups whose password one verification attempt checks (each check is a slow hash). */
export const MAX_VERIFY_CANDIDATES = 10;
/**
 * The pending signup whose stored password matches, checking the clicked link first (the inbox
 * owner usually opens their own mail), then the newest others, at most MAX_VERIFY_CANDIDATES in all,
 * so a flood of signups for one address cannot make a verification hash hundreds of passwords.
 */
export async function pickPendingSignup(
  clickedId: string,
  pending: { id: string; metadata: VerifyMetadata }[],
  password: string,
  check: (hash: string, password: string) => Promise<boolean> = verifyPassword
): Promise<VerifyMetadata | null> {
  const ordered = [
    ...pending.filter((candidate) => candidate.id === clickedId),
    ...pending.filter((candidate) => candidate.id !== clickedId),
  ];
  const tried = new Set<string>();
  for (const candidate of ordered) {
    const hash = candidate.metadata?.passwordHash;
    if (typeof hash !== 'string' || tried.has(hash)) continue;
    if (tried.size >= MAX_VERIFY_CANDIDATES) break;
    tried.add(hash);
    if (await check(hash, password)) return candidate.metadata;
  }
  return null;
}
/** Whether an emailed verify link can still be used (the /verify-email form asks for the password). */
export async function isVerifyTokenValid(token: string): Promise<boolean> {
  const rows = await getAuthPrisma().$queryRaw<{ id: string }[]>`
    SELECT v.id FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id WHERE v.token_hash=${hashToken(token)}
      AND v.purpose='verify' AND v.consumed_at IS NULL AND v.expires_at>NOW() AND u.disabled_at IS NULL AND u.email_verified_at IS NULL`;
  return !!rows[0];
}
/**
 * Proves the email with the emailed link AND the password of one of the pending signups for that
 * address. The link proves the inbox; the password picks which signup the inbox owner made, so a
 * stranger who signed up first with someone else's address (account pre-hijack) never keeps the
 * password, and a stranger's later signup cannot replace the owner's either. The chosen signup's
 * password, name and terms become the account's; every other pending link dies with it.
 */
export async function verifyEmailToken(token: string, password: string, ip?: string | null): Promise<void> {
  let welcome = null as { userId: string; accountId: string } | null;
  const result = await getAuthPrisma().$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      {
        user_id: string;
        id: string;
        full_name: string;
        email: string;
        password_hash: string;
        metadata: VerifyMetadata;
      }[]
    >`
      SELECT v.id,v.user_id,v.metadata,u.full_name,u.email,u.password_hash FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id
      WHERE v.token_hash=${hashToken(token)} AND v.purpose='verify' AND v.consumed_at IS NULL AND v.expires_at>NOW()
        AND u.disabled_at IS NULL AND u.email_verified_at IS NULL FOR UPDATE OF v,u`;
    const row = rows[0];
    if (!row) return 'invalid' as const;
    const pending = await tx.$queryRaw<{ id: string; metadata: VerifyMetadata }[]>`
      SELECT id,metadata FROM auth_verifications WHERE user_id=${row.user_id}::uuid AND purpose='verify'
        AND consumed_at IS NULL AND expires_at>NOW() ORDER BY expires_at DESC FOR UPDATE`;
    let chosen = await pickPendingSignup(row.id, pending, password);
    // Links from before this check (or a plain resend) carry no password: the account's own
    // password must match, with the clicked link's invitation.
    if (!chosen && (await verifyPassword(row.password_hash, password)))
      chosen = { ...row.metadata, passwordHash: undefined };
    if (!chosen) return 'mismatch' as const;
    const fullName =
      typeof chosen.fullName === 'string' && chosen.fullName ? chosen.fullName : row.full_name;
    const terms = typeof chosen.termsVersion === 'string' ? chosen.termsVersion : null;
    await tx.$executeRaw`UPDATE auth_users SET email_verified_at=NOW(),full_name=${fullName},
        password_hash=${typeof chosen.passwordHash === 'string' ? chosen.passwordHash : row.password_hash},password_set=true,
        terms_version=COALESCE(${terms},terms_version),terms_accepted_at=CASE WHEN ${terms}::text IS NULL THEN terms_accepted_at ELSE NOW() END
      WHERE id=${row.user_id}::uuid`;
    await tx.$executeRaw`UPDATE profiles SET full_name=${fullName},updated_at=NOW() WHERE user_id=${row.user_id}::uuid`;
    // Spend every pending link, and drop the password hashes the links carried: once verified,
    // the account's own password_hash is the only copy that should exist.
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=COALESCE(consumed_at,NOW()),metadata=metadata-'passwordHash'
      WHERE user_id=${row.user_id}::uuid AND purpose='verify' AND (consumed_at IS NULL OR metadata->>'passwordHash' IS NOT NULL)`;
    // Nothing should hold a session, second factor or linked sign-in on a row that was never
    // verified; clear them defensively so nothing set up by an earlier signer survives.
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${row.user_id}::uuid`;
    forgetCachedSessions({ userId: row.user_id });
    await tx.$executeRaw`DELETE FROM auth_mfa_factors WHERE user_id=${row.user_id}::uuid`;
    await tx.$executeRaw`DELETE FROM auth_identities WHERE user_id=${row.user_id}::uuid`;
    // Invited signup: join now that the address is proven. A link used or expired meanwhile is
    // skipped; sign-in then falls back to a personal workspace.
    const inviteHash = chosen.inviteTokenHash;
    const invite =
      typeof inviteHash === 'string'
        ? await lockInvitationByHash(tx, inviteHash)
        : null;
    if (invite) {
      await setAuditIp(tx, ip);
      await joinInvitedWorkspace(tx, invite, {
        id: row.user_id,
        fullName,
        email: row.email,
      });
    } else {
      // The personal workspace signup created becomes usable now: welcome its owner once.
      const owned = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM accounts WHERE owner_user_id=${row.user_id}::uuid ORDER BY created_at LIMIT 1`;
      if (owned[0]) welcome = { userId: row.user_id, accountId: owned[0].id };
    }
    return 'verified' as const;
  });
  if (welcome) await sendWorkspaceWelcome(welcome.userId, welcome.accountId);
  if (result === 'invalid')
    throw new AuthError('This link is invalid or expired', 400, 'link_invalid');
  if (result === 'mismatch')
    throw new AuthError(
      'Enter the password you chose when you signed up with this email',
      400,
      'password_mismatch'
    );
}
export async function isRecoveryTokenValid(token: string): Promise<boolean> {
  const rows = await getAuthPrisma().$queryRaw<{ id: string }[]>`
    SELECT v.id FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id WHERE token_hash=${hashToken(token)}
      AND purpose='reset' AND consumed_at IS NULL AND expires_at>NOW() AND u.disabled_at IS NULL`;
  return !!rows[0];
}
export async function resetPassword(
  token: string,
  password: string,
  mfaCode?: string,
  ip?: string | null
): Promise<void> {
  const passwordHash = await hashPassword(password);
  const userId = await mfaTransaction(async (tx) => {
    const rows = await tx.$queryRaw<{ user_id: string; id: string }[]>`
      SELECT v.id,v.user_id FROM auth_verifications v JOIN auth_users u ON u.id=v.user_id
      WHERE v.token_hash=${hashToken(token)} AND v.purpose='reset' AND v.consumed_at IS NULL AND v.expires_at>NOW() AND u.disabled_at IS NULL FOR UPDATE OF u,v`;
    if (!rows[0]) return null;
    await checkMfa(tx, rows[0].user_id, mfaCode, { emailProven: true });
    await tx.$executeRaw`UPDATE auth_users SET password_hash=${passwordHash},password_set=true WHERE id=${rows[0].user_id}::uuid`;
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${rows[0].user_id}::uuid AND purpose IN ('reset','change_email') AND consumed_at IS NULL`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${rows[0].user_id}::uuid`;
    forgetCachedSessions({ userId: rows[0].user_id });
    return rows[0].user_id;
  }).catch(async (error: unknown) => {
    // v1.4-r: the link proves the mailbox, so only a code on WhatsApp is ever sent here.
    await sendCodeForError(error);
    throw error;
  });
  if (!userId)
    throw new AuthError('This link is invalid or expired', 400, 'link_invalid');
  // One row per workspace the person belongs to, so the admins of each see it.
  await auditAfterCommit('auth.password_reset', ip, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT m.account_id,m.user_id,'auth.password_reset',m.user_id::text,'{}'::jsonb
    FROM account_memberships m WHERE m.user_id=${userId}::uuid`);
}
export async function updatePassword(
  context: AuthContext,
  password: string,
  currentPassword: string,
  mfaCode?: string
): Promise<void> {
  const passwordHash = await hashPassword(password);
  await mfaTransaction(async (tx) => {
    const users = await tx.$queryRaw<
      Identity[]
    >`SELECT * FROM auth_users WHERE id=${context.userId}::uuid FOR UPDATE`;
    if (
      !users[0] ||
      !(await verifyPassword(users[0].password_hash, currentPassword))
    )
      throw new AuthError(
        'Current password is incorrect',
        401,
        'current_password_invalid'
      );
    await checkMfa(tx, context.userId, mfaCode);
    await tx.$executeRaw`UPDATE auth_users SET password_hash=${passwordHash},password_set=true WHERE id=${context.userId}::uuid`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${context.userId}::uuid`;
    forgetCachedSessions({ userId: context.userId });
    await tx.$executeRaw`UPDATE auth_verifications SET consumed_at=NOW() WHERE user_id=${context.userId}::uuid AND purpose IN ('reset','change_email') AND consumed_at IS NULL`;
  });
}
