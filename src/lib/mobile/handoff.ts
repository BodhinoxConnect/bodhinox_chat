// The browser hand-off of the phone app: a one-time address that lets one browser finish one thing (docs/architecture/
// authentication-validation.md). The app asks for it with its sign-in; the page's button spends the code and gives that
// browser a hand-off cookie; the completion route takes the cookie. The cookie is not a sign-in: only the functions here
// and the integrations' callbacks (handoff-callback.ts) read it, and they return the member and workspace of the stored row, never of the request.
// The app role adds the row (a member's own, admins only). Everything after that has no sign-in yet, so it runs on the
// identity role by digest, and every step reads the member's live sign-in and role again.
import { createHmac } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { NextResponse } from 'next/server';
import { appOrigin, hashToken, randomToken } from '@/lib/auth/csrf';
import { areaRole, customRoleOf, type CustomRoleRow, type RoleHolder } from '@/lib/auth/custom-roles';
import { setAuditIp } from '@/lib/auth/request-ip';
import { isAccountRole, type AccountRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import type { AuthContext } from '@/lib/auth/session';
import { sessionEndSql } from '@/lib/auth/session-lifetime';
import { getAuthPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { embeddedSignupConfigured } from '@/lib/whatsapp/embedded-signup-connect';
import { HANDOFF_PAGE_PATH, handoffCookieName, mobileHandoffEnabled } from './config';
import { integrationConfigured, integrationRole, isIntegrationProvider, type IntegrationProvider } from './handoff-integrations';

export { handoffCookieName };

export const HANDOFF_PURPOSES = ['meta_ads', 'whatsapp_signup', 'integration'] as const;
export type HandoffPurpose = (typeof HANDOFF_PURPOSES)[number];
/** From asking for the address to pressing the button on the page. */
export const HANDOFF_CODE_SECONDS = 5 * 60;
/** From the button to the finished connection. */
export const HANDOFF_COOKIE_SECONDS = 15 * 60;

/** randomToken(): 256 bits, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Whether this server can finish `purpose` at all: the settings the website's own connect needs. */
export function handoffLive(purpose: HandoffPurpose, provider?: IntegrationProvider | null): boolean {
  if (!mobileHandoffEnabled()) return false;
  if (purpose === 'meta_ads') return metaAdsConfig() !== null;
  if (purpose === 'whatsapp_signup') return embeddedSignupConfigured();
  return !!provider && integrationConfigured(provider);
}

/** The area of the website's own route for the same connection. */
const PURPOSE_AREAS: Record<Exclude<HandoffPurpose, 'integration'>, Area> = { meta_ads: 'ads', whatsapp_signup: 'channels' };

/** The member's role for this connection, as the website's route sees it with a custom role; null = no access. */
export function handoffRole(member: RoleHolder, purpose: HandoffPurpose, provider?: IntegrationProvider | null): AccountRole | null {
  if (purpose === 'integration') return provider ? integrationRole(member, provider) : null;
  return areaRole(member, PURPOSE_AREAS[purpose]);
}

export interface HandoffActor {
  handoffId: string;
  accountId: string;
  userId: string;
  /** The app sign-in that asked for the address. */
  sessionId: string;
  /** For this purpose (handoffRole); 'viewer' without access, which every check of a connection refuses. */
  role: AccountRole;
  /** The workspace's name, shown on the page so nobody connects to a workspace they do not know. */
  workspace: string;
  /** The member's email address, masked: the full one never leaves this file. */
  requestedBy: string;
  purpose: HandoffPurpose;
  /** Set for an integration, and only for one. */
  provider: IntegrationProvider | null;
}

/** 'a***@example.com' */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 1 ? '***' : `${[...email][0]}***${email.slice(at)}`;
}

/** A new address for this member, workspace and purpose; `role` is the member's handoffRole. The code is returned once and only its digest is stored. */
export async function createHandoff(session: Pick<AuthContext, 'accountId' | 'userId' | 'role' | 'sessionId'>,
  purpose: HandoffPurpose, provider: IntegrationProvider | null = null): Promise<{ url: string; expires_in: number }> {
  const { accountId, userId, role, sessionId } = session;
  const code = randomToken();
  await withTenant({ accountId, userId, role }, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO mobile_handoffs(account_id,user_id,session_id,purpose,provider,code_hash,expires_at)
      VALUES(${accountId}::uuid,${userId}::uuid,${sessionId}::uuid,${purpose},${provider},${hashToken(code)},
        now()+${HANDOFF_CODE_SECONDS}*INTERVAL '1 second') RETURNING id`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,'mobile.handoff_created',${row.id},${JSON.stringify({ purpose, ...(provider ? { provider } : {}) })}::jsonb)`;
  });
  return { url: `${appOrigin()}${HANDOFF_PAGE_PATH}/${code}`, expires_in: HANDOFF_CODE_SECONDS };
}

const UNUSED = Prisma.sql`h.used_at IS NULL AND h.expires_at > now()`;
const OPEN = Prisma.sql`h.finished_at IS NULL AND h.used_at > now() - ${HANDOFF_COOKIE_SECONDS}*INTERVAL '1 second'`;

/** The hand-off's member as they are now: still in the workspace, still signed in to the app, account not disabled. */
async function actorWhere(where: Prisma.Sql): Promise<HandoffActor | null> {
  const [row] = await getAuthPrisma().$queryRaw<(CustomRoleRow & { id: string; account_id: string; user_id: string; session_id: string; purpose: HandoffPurpose; provider: string | null; role: string; workspace: string; email: string })[]>`
    SELECT h.id, h.account_id, h.user_id, h.session_id, h.purpose, h.provider, m.role, a.name AS workspace, u.email, m.custom_role_id, r.name AS custom_role_name,
      r.base_role AS custom_base_role, r.access AS custom_access, r.restricted_permissions AS custom_restricted
    FROM mobile_handoffs h
    JOIN accounts a ON a.id=h.account_id
    JOIN account_memberships m ON m.account_id=h.account_id AND m.user_id=h.user_id
    LEFT JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
    JOIN auth_users u ON u.id=h.user_id AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
    JOIN auth_sessions s ON s.id=h.session_id AND s.user_id=h.user_id AND s.revoked_at IS NULL AND ${sessionEndSql()} > now()
    WHERE ${where}`;
  if (!row || !isAccountRole(row.role)) return null;
  const provider = row.purpose === 'integration' && isIntegrationProvider(row.provider) ? row.provider : null;
  if (row.purpose === 'integration' && !provider) return null;
  const role = handoffRole({ role: row.role, customRole: customRoleOf(row) }, row.purpose, provider) ?? 'viewer';
  return { handoffId: row.id, accountId: row.account_id, userId: row.user_id, sessionId: row.session_id, role, workspace: row.workspace,
    requestedBy: maskEmail(row.email), purpose: row.purpose, provider };
}

/** The value the page sends back in x-csrf-token: made from the HttpOnly cookie, so only our page can hold it. */
export const handoffCsrf = (cookie: string): string => createHmac('sha256', cookie).update('mobile-handoff-csrf').digest('base64url');

/**
 * What the page shows for a code; null = the link has ended. Reads only: opening the page never spends the code. A code
 * already spent still shows its page in the one browser that holds its cookie (a reload in the middle), with the csrf value.
 */
export async function readHandoffPage(code: string, cookie: string | undefined): Promise<(HandoffActor & { csrf: string | null }) | null> {
  if (!mobileHandoffEnabled() || !TOKEN.test(code)) return null;
  const unused = await actorWhere(Prisma.sql`h.code_hash=${hashToken(code)} AND ${UNUSED}`);
  if (unused) return { ...unused, csrf: null };
  if (!cookie || !TOKEN.test(cookie)) return null;
  const open = await actorWhere(Prisma.sql`h.code_hash=${hashToken(code)} AND h.cookie_hash=${hashToken(cookie)} AND ${OPEN}`);
  return open && { ...open, csrf: handoffCsrf(cookie) };
}

/** The member behind an unspent code of exactly this purpose. Does not spend it. */
export async function actorOfCode(code: string, purpose: HandoffPurpose): Promise<HandoffActor | null> {
  if (!TOKEN.test(code)) return null;
  return actorWhere(Prisma.sql`h.code_hash=${hashToken(code)} AND h.purpose=${purpose} AND ${UNUSED}`);
}

/** Spends the code: of two presses at the same time one gets the cookie value, the other null. */
export async function spendCode(actor: HandoffActor, ip: string | null): Promise<string | null> {
  const cookie = randomToken();
  const spent = await getAuthPrisma().$transaction(async (tx) => {
    await setAuditIp(tx, ip);
    const changed = await tx.$executeRaw`UPDATE mobile_handoffs h SET used_at=now(), cookie_hash=${hashToken(cookie)}
      WHERE h.id=${actor.handoffId}::uuid AND ${UNUSED}`;
    if (changed !== 1) return false;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'mobile.handoff_used',${actor.handoffId},${JSON.stringify({ purpose: actor.purpose, ...(actor.provider ? { provider: actor.provider } : {}) })}::jsonb)`;
    return true;
  });
  return spent ? cookie : null;
}

/** The member behind a hand-off cookie, for exactly this purpose and while it is open. */
export async function actorOfCookie(cookie: string | undefined, purpose: HandoffPurpose): Promise<HandoffActor | null> {
  if (!cookie || !TOKEN.test(cookie)) return null;
  return actorWhere(Prisma.sql`h.cookie_hash=${hashToken(cookie)} AND h.purpose=${purpose} AND ${OPEN}`);
}

/** The connection was made, or an integration's sign-in answered: the cookie opens nothing any more. False when it was finished already. */
export async function finishHandoff(actor: HandoffActor): Promise<boolean> {
  return 1 === await getAuthPrisma().$executeRaw`UPDATE mobile_handoffs SET finished_at=now() WHERE id=${actor.handoffId}::uuid AND finished_at IS NULL`;
}

/** Gives the browser the cookies `purpose` needs; an empty value takes them away. */
export function setHandoffCookies(response: NextResponse, value: string, purpose: HandoffPurpose): void {
  // The page's is 'lax': it only shows the page again after a reload, and the app opened that page from outside.
  for (const [kind, path, sameSite] of [['page', HANDOFF_PAGE_PATH, 'lax'], ['api', '/api/mobile/handoff', 'strict'],
    // 'lax': the provider sends the browser back from its own site.
    ...(purpose === 'integration' ? [['callback', '/api/integrations', 'lax']] as const : [])] as const)
    response.cookies.set(handoffCookieName(kind), value,
      { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite, path, maxAge: value ? HANDOFF_COOKIE_SECONDS : 0 });
}
