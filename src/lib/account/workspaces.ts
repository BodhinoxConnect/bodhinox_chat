// "Create another workspace" (Phase 14). A signed-in user with a verified email
// (every live session has one) creates a workspace they own: the account, the
// owner membership and its initial plan (NEW_WORKSPACE_PLAN, or the lowest plan when unset), in one
// identity-role transaction with the same SQL as signup's personal workspace.
// The caller's session then switches to it (switchTenant). Capped per owner so a
// script cannot mint workspaces without limit; the route also rate limits.

import { randomUUID } from 'node:crypto';

import { getAuthPrisma } from '@/lib/db/prisma';
import type { AuthContext } from '@/lib/auth/session';
import { assignInitialPlan } from '@/lib/billing/new-workspace-plan';
import { AccountActionError } from './deletion';
import { insertAccountWithSlug, SlugTakenError } from './account-slug';
import { isValidSlug, normalizeSlug, slugProblem } from './slug';
import { sendWorkspaceWelcome } from './welcome-email';

/** Workspaces one person may own at a time. */
export const MAX_OWNED_WORKSPACES = 20;
export const WORKSPACE_NAME_MAX = 100;

/** A trimmed, single-line workspace name, or null when unusable. */
export function normalizeWorkspaceName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return name.length >= 1 && name.length <= WORKSPACE_NAME_MAX ? name : null;
}

/**
 * A chosen link name, normalized, or undefined when none was given (one is generated). Refuses an
 * invalid (400 invalid_slug) or reserved (400 reserved_slug) one.
 */
export function parseChosenSlug(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const slug = normalizeSlug(raw);
  const problem = slug === null ? 'invalid_slug' : slugProblem(slug);
  if (problem) throw new AccountActionError(problem, 400);
  return slug!;
}

export async function createWorkspace(
  context: AuthContext,
  rawName: unknown,
  rawSlug?: unknown,
): Promise<{ accountId: string; name: string; slug: string }> {
  const name = normalizeWorkspaceName(rawName);
  if (!name) throw new AccountActionError('invalid_name', 400);
  const chosenSlug = parseChosenSlug(rawSlug);
  const created = await getAuthPrisma().$transaction(async (tx) => {
    // Serialises this user's creations so the cap holds under concurrent requests.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`create-workspace:${context.userId}`}, 0))`;
    const users = await tx.$queryRaw<{ full_name: string; email: string }[]>`
      SELECT full_name, email FROM auth_users WHERE id=${context.userId}::uuid AND disabled_at IS NULL AND deleted_at IS NULL
        AND email_verified_at IS NOT NULL`;
    const user = users[0];
    if (!user) throw new AccountActionError('email_unverified', 403);
    const owned = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM account_memberships WHERE user_id=${context.userId}::uuid AND role='owner'`;
    if ((owned[0]?.n ?? 0) >= MAX_OWNED_WORKSPACES) throw new AccountActionError('workspace_limit', 409);
    const accountId = randomUUID();
    await tx.$executeRaw`SELECT set_config('app.user_id',${context.userId},true),set_config('app.account_id',${accountId},true),set_config('app.account_role','owner',true)`;
    let slug: string;
    try {
      slug = await insertAccountWithSlug(tx, { id: accountId, name, ownerUserId: context.userId, chosenSlug });
    } catch (error) {
      if (error instanceof SlugTakenError) throw new AccountActionError('slug_taken', 409);
      throw error;
    }
    await tx.$executeRaw`INSERT INTO account_memberships(id,account_id,user_id,role) VALUES(${randomUUID()}::uuid,${accountId}::uuid,${context.userId}::uuid,'owner')`;
    await tx.$executeRaw`INSERT INTO profiles(id,user_id,full_name,email,account_id,account_role) VALUES(${randomUUID()}::uuid,${context.userId}::uuid,${user.full_name},${user.email},${accountId}::uuid,'owner')
      ON CONFLICT(user_id) DO NOTHING`;
    // NEW_WORKSPACE_PLAN, or the lowest plan when unset (never the unrestricted default).
    await assignInitialPlan(tx, accountId);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${context.userId}::uuid,'workspace.created',${accountId},${JSON.stringify({ from_account: context.accountId, slug })}::jsonb)`;
    return { accountId, name, slug };
  });
  await sendWorkspaceWelcome(context.userId, created.accountId);
  return created;
}

/**
 * /w/<slug>: the workspace with that link name, looked up ONLY among the signed-in user's own
 * memberships (the same membership switchTenant requires), so a non-member and a link name that
 * does not exist are indistinguishable. `current` says whether the session is already in it.
 */
export async function resolveWorkspaceLink(
  context: Pick<AuthContext, 'userId' | 'accountId'>,
  rawSlug: unknown,
): Promise<{ accountId: string; name: string; current: boolean } | null> {
  const slug = normalizeSlug(rawSlug);
  if (!slug || !isValidSlug(slug)) return null;
  const rows = await getAuthPrisma().$queryRaw<{ id: string; name: string }[]>`
    SELECT a.id, a.name FROM accounts a
    JOIN account_memberships m ON m.account_id=a.id AND m.user_id=${context.userId}::uuid
    WHERE lower(a.slug)=${slug}`;
  const row = rows[0];
  return row ? { accountId: row.id, name: row.name, current: row.id === context.accountId } : null;
}
