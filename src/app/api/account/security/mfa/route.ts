// v1.4-q, behind MFA_TEAM_ENFORCEMENT_ENABLED (404 when off, before the session is read).
// GET (admins and owners): 200 { requireMfa, allowEmail, allowSms, graceEndsAt, emailAvailable, ownerMethod, members }: the
//   rule, the caller's own second step and each member's ('totp', 'email', 'whatsapp', 'sms' or null). Never a secret or a code.
// PUT (owners) { requireMfa, allowEmail, allowSms?, mfaCode? }: same answer; without allowSms that stays as it is. 409 owner_mfa_required unless the owner's own second
//   step meets the rule. Making the rule looser needs the owner's code: 401 mfa_required or mfa_invalid. One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { checkMfa, mfaTransaction, sendCodeForError } from '@/lib/auth/mfa';
import { emailCodesAvailable, mfaTeamEnforcementEnabled } from '@/lib/auth/mfa-config';
import { listMemberMfa, loadMfaRule, loosensMfa, methodAllowed, saveMfaRule, verifiedMethod, type SavedMfaRule } from '@/lib/auth/mfa-policy';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { enforceAuthRateLimit } from '@/lib/auth/service';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });
const schema = z.object({ requireMfa: z.boolean(), allowEmail: z.boolean(), allowSms: z.boolean().optional(), mfaCode: z.string().min(1).max(100).optional() }).strict();

async function member(request: Request, minimum: AccountRole) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, minimum)) throw new ForbiddenError('Insufficient workspace role');
  return { session, tenant: { accountId: session.accountId, userId: session.userId, role: session.role } };
}
async function answer(session: AuthContext, rule: SavedMfaRule) {
  return NextResponse.json({
    ...rule,
    emailAvailable: emailCodesAvailable(),
    ownerMethod: await verifiedMethod(session.userId),
    members: await listMemberMfa(session.accountId),
  }, { headers });
}

export async function GET(request: Request) {
  if (!mfaTeamEnforcementEnabled()) return off();
  try {
    const { session, tenant } = await member(request, 'admin');
    return await answer(session, await loadMfaRule(tenant));
  } catch (error) {
    return authError(error);
  }
}

export async function PUT(request: Request) {
  if (!mfaTeamEnforcementEnabled()) return off();
  try {
    const { session, tenant } = await member(request, 'owner');
    await assertMutation(request, session);
    const limit = await checkRateLimit(`securitySettings:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { mfaCode, ...rule } = schema.parse(await request.json());
    const method = await verifiedMethod(session.userId), current = await loadMfaRule(tenant);
    if (!methodAllowed(method, { allowEmail: rule.allowEmail, allowSms: rule.allowSms ?? current.allowSms }))
      throw new AuthError('Set up two-step login for yourself first', 409, 'owner_mfa_required');
    const loosens = loosensMfa(current, rule);
    if (loosens) {
      // Guesses count against the same limit as every other use of the owner's code.
      if (mfaCode) await enforceAuthRateLimit('mfa', session.userId);
      try {
        await mfaTransaction((tx) => checkMfa(tx, session.userId, mfaCode));
      } catch (error) {
        await sendCodeForError(error, session.accountId);
        throw error;
      }
    }
    return await answer(session, await saveMfaRule(tenant, rule, loosens));
  } catch (error) {
    return authError(error);
  }
}
