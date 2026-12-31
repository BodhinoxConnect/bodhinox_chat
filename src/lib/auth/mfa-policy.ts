import { getAuthPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { AuthError } from './errors';
import { MFA_GRACE_DAYS, mfaTeamEnforcementEnabled } from './mfa-config';
import type { AccountRole } from './roles';
import type { AuthTransaction } from './service';
import { forgetCachedSessions } from './session-cache';

/**
 * v1.4-q: a workspace's rule "Require two-step login for everyone" (account_security_settings).
 *
 * During the 7-day grace a member who does not meet the rule gets a session that ends with the grace; after it, one
 * that may only set up two-step login (auth_sessions.enrollment_only). Sessions older than the rule live 7 days at
 * most, so none outlives the grace and no request needs an extra check. After a change to "Authenticator app only" once
 * the grace is over, people with email codes keep the sessions they have (7 days at most). A phone app session can live
 * longer (session-lifetime.ts): saving the rule cuts it to the same ends, and each renewal applies the rule again.
 */
export type MfaMethod = 'totp' | 'email' | 'whatsapp' | 'sms';
/** `allowEmail` covers every code that is sent to the person: by email, on WhatsApp (v1.4-r) and by SMS (v2.3-c), which needs `allowSms` too. */
export interface MfaPolicy {
  required: boolean;
  satisfied: boolean;
  /** The grace is over: the session may only set up two-step login. */
  enrollmentOnly: boolean;
  /** Inside the grace and not set up yet: when that ends, and with it the session. */
  dueAt: Date | null;
  allowEmail: boolean;
  allowSms: boolean;
}
/** Whether this second step is one the workspace accepts. */
export const methodAllowed = (method: MfaMethod | null, { allowEmail, allowSms = true }: { allowEmail: boolean; allowSms?: boolean }): boolean =>
  method === 'totp' || (!!method && allowEmail && (method !== 'sms' || allowSms));
export function decideMfaPolicy(input: {
  switchOn: boolean;
  required: boolean;
  from: Date | null;
  allowEmail: boolean;
  allowSms?: boolean;
  method: MfaMethod | null;
  now?: number;
}): MfaPolicy {
  const { allowEmail, allowSms = true, method, from, now = Date.now() } = input;
  const required = input.switchOn && input.required;
  const satisfied = methodAllowed(method, { allowEmail, allowSms });
  const inGrace = !!from && now < from.getTime();
  const open = required && !satisfied;
  return { required, satisfied, enrollmentOnly: open && !inGrace, dueAt: open && inGrace ? from : null, allowEmail, allowSms };
}

type SettingsRow = { require_mfa: boolean; require_mfa_from: Date | null; mfa_allow_email: boolean; mfa_allow_sms: boolean };
/** The rule of `accountId` applied to one person. No query while the switch is off. */
export async function mfaPolicyFor(tx: Pick<AuthTransaction, '$queryRaw'>, userId: string, accountId: string): Promise<MfaPolicy> {
  if (!mfaTeamEnforcementEnabled())
    return decideMfaPolicy({ switchOn: false, required: false, from: null, allowEmail: true, method: null });
  const [row] = await tx.$queryRaw<(Partial<SettingsRow> & { kind: MfaMethod | null })[]>`
    SELECT s.require_mfa,s.require_mfa_from,s.mfa_allow_email,s.mfa_allow_sms,
      (SELECT f.kind FROM auth_mfa_factors f WHERE f.user_id=${userId}::uuid AND f.verified_at IS NOT NULL) AS kind
    FROM (SELECT 1) one LEFT JOIN account_security_settings s ON s.account_id=${accountId}::uuid`;
  return decideMfaPolicy({
    switchOn: true,
    required: row?.require_mfa === true,
    from: row?.require_mfa_from ?? null,
    allowEmail: row?.mfa_allow_email !== false,
    allowSms: row?.mfa_allow_sms !== false,
    method: row?.kind ?? null,
  });
}

/** After a session moved into `accountId` without the person asking for it (leaving a workspace): the rule there applies. */
export async function applyPolicyToMovedSession(tx: AuthTransaction, sessionId: string, userId: string, accountId: string): Promise<void> {
  if (!mfaTeamEnforcementEnabled()) return;
  const policy = await mfaPolicyFor(tx, userId, accountId);
  await tx.$executeRaw`UPDATE auth_sessions SET enrollment_only=${policy.enrollmentOnly},
    expires_at=LEAST(expires_at,COALESCE(${policy.dueAt}::timestamptz,expires_at)) WHERE id=${sessionId}::uuid`;
}

export interface MemberMfa {
  userId: string;
  name: string;
  email: string;
  role: AccountRole;
  method: MfaMethod | null;
}
/** The caller's own workspace only. Factors are readable by the identity role alone, so this does not use withTenant. */
export async function listMemberMfa(accountId: string): Promise<MemberMfa[]> {
  return getAuthPrisma().$queryRaw<MemberMfa[]>`
    SELECT u.id::text AS "userId",u.full_name AS name,u.email,m.role::text AS role,f.kind AS method
    FROM account_memberships m JOIN auth_users u ON u.id=m.user_id
    LEFT JOIN auth_mfa_factors f ON f.user_id=m.user_id AND f.verified_at IS NOT NULL
    WHERE m.account_id=${accountId}::uuid ORDER BY (f.id IS NOT NULL),u.full_name,u.email LIMIT 500`;
}
export async function verifiedMethod(userId: string): Promise<MfaMethod | null> {
  const rows = await getAuthPrisma().$queryRaw<{ kind: MfaMethod }[]>`
    SELECT kind FROM auth_mfa_factors WHERE user_id=${userId}::uuid AND verified_at IS NOT NULL`;
  return rows[0]?.kind ?? null;
}

export interface MfaRule {
  requireMfa: boolean;
  allowEmail: boolean;
  /** v2.3-c. Left out of a change: stays as it is. */
  allowSms?: boolean;
}
export type SavedMfaRule = Required<MfaRule> & { graceEndsAt: string | null };
const ruleOf = (row: SettingsRow | undefined): SavedMfaRule => ({
  requireMfa: row?.require_mfa === true,
  allowEmail: row?.mfa_allow_email !== false,
  allowSms: row?.mfa_allow_sms !== false,
  graceEndsAt: row?.require_mfa ? (row.require_mfa_from?.toISOString() ?? null) : null,
});
export async function loadMfaRule(tenant: TenantContext): Promise<SavedMfaRule> {
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<SettingsRow[]>`
    SELECT require_mfa,require_mfa_from,mfa_allow_email,mfa_allow_sms FROM account_security_settings WHERE account_id=${tenant.accountId}::uuid`);
  return ruleOf(rows[0]);
}
/** Whether a change makes signing in easier: the owner confirms that with their own code. */
export const loosensMfa = (before: MfaRule, after: MfaRule): boolean =>
  (before.requireMfa && !after.requireMfa) || (!before.allowEmail && after.allowEmail) || (before.allowSms === false && after.allowSms === true);

/**
 * Owner only (the row policy refuses anyone else). `confirmed`: the owner's own code was checked. One audit row with
 * the change. Sessions waiting to enrol that the new rule no longer stops become full ones at their next request.
 */
export async function saveMfaRule(tenant: TenantContext & { userId: string }, next: MfaRule, confirmed: boolean): Promise<SavedMfaRule> {
  const { requireMfa, allowEmail } = next;
  const saved = await withTenant(tenant, async (tx) => {
    const [current] = await tx.$queryRaw<SettingsRow[]>`
      SELECT require_mfa,require_mfa_from,mfa_allow_email,mfa_allow_sms FROM account_security_settings WHERE account_id=${tenant.accountId}::uuid FOR UPDATE`;
    const before = ruleOf(current);
    if (!confirmed && loosensMfa(before, next))
      throw new AuthError('Enter your authenticator or recovery code', 401, 'mfa_required');
    const allowSms = next.allowSms ?? before.allowSms;
    if (before.requireMfa === requireMfa && before.allowEmail === allowEmail && before.allowSms === allowSms) return before;
    // Stricter during the grace: a full new one (without sent codes, refusing SMS as well changes nothing). Once the grace is over it stays over, or people held on the setup
    // page would get in again; those with email codes then switch to an app in place at their next sign-in.
    const inGrace = !!current?.require_mfa_from && current.require_mfa_from.getTime() > Date.now();
    const restart = requireMfa && (!before.requireMfa || (inGrace && before.allowEmail && (!allowEmail || (before.allowSms && !allowSms))));
    const [row] = await tx.$queryRaw<SettingsRow[]>`
      INSERT INTO account_security_settings AS s(account_id,require_mfa,require_mfa_from,mfa_allow_email,mfa_allow_sms,updated_by)
      VALUES(${tenant.accountId}::uuid,${requireMfa},CASE WHEN ${requireMfa}::boolean THEN NOW()+make_interval(days => ${MFA_GRACE_DAYS}::int) END,
        ${allowEmail},${allowSms},${tenant.userId}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET require_mfa=EXCLUDED.require_mfa,mfa_allow_email=EXCLUDED.mfa_allow_email,mfa_allow_sms=EXCLUDED.mfa_allow_sms,
        require_mfa_from=CASE WHEN ${restart}::boolean THEN EXCLUDED.require_mfa_from ELSE s.require_mfa_from END,
        updated_by=EXCLUDED.updated_by,updated_at=NOW()
      RETURNING require_mfa,require_mfa_from,mfa_allow_email,mfa_allow_sms`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${tenant.accountId}::uuid,${tenant.userId}::uuid,'account.mfa_requirement_updated',${tenant.accountId},
        ${JSON.stringify({ require_mfa: requireMfa, allow_email: allowEmail, ...(before.allowSms === allowSms ? {} : { allow_sms: allowSms }) })}::jsonb)`;
    return ruleOf(row);
  });
  if (!saved.requireMfa || saved.allowEmail)
    await getAuthPrisma().$executeRaw`UPDATE auth_sessions s SET enrollment_only=false
      WHERE s.account_id=${tenant.accountId}::uuid AND s.enrollment_only AND (${!saved.requireMfa}::boolean
        OR EXISTS(SELECT 1 FROM auth_mfa_factors f WHERE f.user_id=s.user_id AND (f.kind IN ('email','whatsapp') OR (f.kind='sms' AND ${saved.allowSms}::boolean)) AND f.verified_at IS NOT NULL))`;
  // Longer phone app sessions of people who do not meet the rule: they end with the grace; once it is over, after the
  // 7 days a website session has. No filter on expires_at, so one being renewed right now is cut as well.
  if (saved.requireMfa && saved.graceEndsAt)
    await getAuthPrisma().$executeRaw`UPDATE auth_sessions s
      SET expires_at=LEAST(s.expires_at,CASE WHEN ${saved.graceEndsAt}::timestamptz>NOW() THEN ${saved.graceEndsAt}::timestamptz ELSE s.created_at+INTERVAL '7 days' END)
      WHERE s.account_id=${tenant.accountId}::uuid AND s.client_mode='token' AND s.revoked_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM auth_mfa_factors f WHERE f.user_id=s.user_id AND f.verified_at IS NOT NULL
          AND (f.kind='totp' OR (${saved.allowEmail}::boolean AND (f.kind<>'sms' OR ${saved.allowSms}::boolean))))`;
  forgetCachedSessions({ accountId: tenant.accountId });
  return saved;
}
