import { getAuthPrisma } from '@/lib/db/prisma';
import { rolesBelow } from './device-sessions';
import { AuthError, ForbiddenError } from './errors';
import { checkMfa, confirmIdentity, mfaTransaction, sendCodeForError } from './mfa';
import { setAuditIp } from './request-ip';
import type { AccountRole } from './roles';
import type { AuthTransaction } from './service';
import type { AuthContext } from './session';

/**
 * v1.4-r: the login phone of each member, set by an owner or admin. It is a permission, not a second step: nothing
 * changes for the member until they confirm the number themselves with a code (mfa.ts), so nobody can point another
 * person's second step at their own phone. Identity role with an explicit account_id and a live role check, like
 * device-sessions.ts: the app role cannot read these numbers, and a removal must touch the factor in the same transaction.
 */
export interface MemberPhone {
  /** With a leading "+"; null: none set. */
  phone: string | null;
  /** confirmed: the member's sign-in codes go to this number now. */
  status: 'none' | 'pending' | 'confirmed';
  /** This member signs in with codes on WhatsApp confirmed through this workspace: removing the number stops them. */
  usesWhatsApp: boolean;
  /** v2.3-c: the same, by SMS. Left out for everyone else. */
  usesSms?: true;
}
type Acting = Pick<AuthContext, 'userId' | 'accountId'>;
/**
 * How long one confirmed second step covers setting the numbers of several members, so that an owner whose codes come to
 * their phone does not use up the few that can be sent. Counted from the code, never extended, on the same session only
 * (auth_sessions.login_phones_confirmed_at). Nothing else accepts it: a removal and the caller's own number need their own code.
 */
const CONFIRMED_MINUTES = 5;
const notMember = () => new AuthError('Member not found', 404, 'not_member');

/**
 * Owners manage everyone and themselves; admins the roles below theirs, where a custom role based on admin (v3.2-a) counts
 * as admin. The same 404 for anyone else.
 */
async function assertManages(db: Pick<AuthTransaction, '$queryRaw'>, context: Acting, userId: string): Promise<void> {
  const rows = await db.$queryRaw<{ user_id: string; role: AccountRole }[]>`
    SELECT m.user_id,CASE WHEN cr.base_role='admin' AND m.user_id=${userId}::uuid THEN 'admin' ELSE m.role::text END AS role
    FROM account_memberships m LEFT JOIN account_roles cr ON cr.account_id=m.account_id AND cr.id=m.custom_role_id
    WHERE m.account_id=${context.accountId}::uuid AND m.user_id IN (${context.userId}::uuid,${userId}::uuid)`;
  const actor = rows.find((row) => row.user_id === context.userId)?.role;
  if (actor !== 'owner' && actor !== 'admin') throw new ForbiddenError('Insufficient workspace role');
  const target = rows.find((row) => row.user_id === userId)?.role;
  if (!target || !(rolesBelow(actor).includes(target) || (actor === 'owner' && userId === context.userId))) throw notMember();
}
async function read(db: Pick<AuthTransaction, '$queryRaw'>, context: Acting, userId: string): Promise<MemberPhone> {
  const [row] = await db.$queryRaw<{ phone: string | null; confirmed: boolean; uses: 'whatsapp' | 'sms' | null }[]>`
    SELECT p.phone,p.verified_at IS NOT NULL AND f.whatsapp_phone IS NOT DISTINCT FROM p.phone AS confirmed,
      CASE WHEN f.whatsapp_phone IS NOT NULL AND f.whatsapp_account_id=${context.accountId}::uuid THEN f.kind END AS uses
    FROM (SELECT 1) one LEFT JOIN auth_member_phones p ON p.account_id=${context.accountId}::uuid AND p.user_id=${userId}::uuid
      LEFT JOIN auth_mfa_factors f ON f.user_id=${userId}::uuid AND f.kind IN ('whatsapp','sms') AND f.verified_at IS NOT NULL`;
  return {
    phone: row.phone && `+${row.phone}`,
    status: !row.phone ? 'none' : row.confirmed ? 'confirmed' : 'pending',
    usesWhatsApp: row.uses === 'whatsapp',
    ...(row.uses === 'sms' ? { usesSms: true } : {}),
  };
}
export async function getMemberPhone(context: Acting, userId: string): Promise<MemberPhone> {
  await assertManages(getAuthPrisma(), context, userId);
  return read(getAuthPrisma(), context, userId);
}

/**
 * Sets (`phone`: digits with country code) or removes (null) a member's login phone, after the caller confirmed who
 * they are with their password (or recent Google sign-in) and their own second step (one code covers several: CONFIRMED_MINUTES).
 * A new number waits for the member; their confirmed one keeps working until then. Removing it stops codes to a number
 * confirmed through this workspace at once, but never drops the second step: the member needs a recovery code.
 */
export async function saveMemberPhone(
  context: AuthContext,
  userId: string,
  phone: string | null,
  input: { password?: string; mfaCode?: string; ip?: string | null }
): Promise<MemberPhone> {
  try {
    return await mfaTransaction(async (tx) => {
      // Both people in one order, before confirmIdentity takes the caller's row: two such changes cannot block each
      // other, and sign-ins and confirmations of the member wait. Only a member of this workspace is ever locked.
      await tx.$queryRaw`SELECT id FROM auth_users WHERE id=${context.userId}::uuid OR id=(SELECT user_id FROM account_memberships
        WHERE account_id=${context.accountId}::uuid AND user_id=${userId}::uuid) ORDER BY id FOR UPDATE`;
      await confirmIdentity(tx, context, input.password);
      const covered = !input.mfaCode && phone !== null && userId !== context.userId && !!(await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM auth_sessions WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid AND revoked_at IS NULL
          AND login_phones_confirmed_at>NOW()-${CONFIRMED_MINUTES}*INTERVAL '1 minute'`)[0];
      if (!covered && await checkMfa(tx, context.userId, input.mfaCode))
        await tx.$executeRaw`UPDATE auth_sessions SET login_phones_confirmed_at=NOW() WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid`;
      await tx.$queryRaw`SELECT id FROM account_memberships WHERE account_id=${context.accountId}::uuid
        AND user_id IN (${context.userId}::uuid,${userId}::uuid) ORDER BY id FOR UPDATE`;
      await assertManages(tx, context, userId);

      let changed: number;
      if (phone) {
        changed = await tx.$executeRaw`INSERT INTO auth_member_phones AS p(account_id,user_id,phone,set_by)
          VALUES(${context.accountId}::uuid,${userId}::uuid,${phone},${context.userId}::uuid)
          ON CONFLICT(account_id,user_id) DO UPDATE SET phone=EXCLUDED.phone,verified_at=NULL,set_by=EXCLUDED.set_by,updated_at=NOW()
          WHERE p.phone<>EXCLUDED.phone`;
      } else {
        changed = await tx.$executeRaw`DELETE FROM auth_member_phones WHERE account_id=${context.accountId}::uuid AND user_id=${userId}::uuid`;
        const stopped = await tx.$executeRaw`UPDATE auth_mfa_factors SET whatsapp_phone=NULL
          WHERE user_id=${userId}::uuid AND kind IN ('whatsapp','sms') AND whatsapp_account_id=${context.accountId}::uuid AND whatsapp_phone IS NOT NULL`;
        if (stopped)
          await tx.$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE user_id=${userId}::uuid AND channel IN ('whatsapp','sms') AND consumed_at IS NULL`;
        changed += stopped;
      }
      if (changed) {
        await setAuditIp(tx, input.ip);
        await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
          VALUES(${context.accountId}::uuid,${context.userId}::uuid,${phone ? 'member.login_phone_set' : 'member.login_phone_removed'},${userId},'{}'::jsonb)`;
      }
      return read(tx, context, userId);
    });
  } catch (error) {
    await sendCodeForError(error, context.accountId);
    throw error;
  }
}
