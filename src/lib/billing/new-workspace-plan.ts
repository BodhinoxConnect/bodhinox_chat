// The plan a brand-new workspace starts on (Phase 14; audit finding 41; billing phase B).
//
// Every path that creates a workspace (email signup, Google signup, "create
// another workspace") gives it an initial plan, no provider ids, pinned to the
// plan's current version, in the same identity-role transaction, through
// billing_assign_initial_plan:
//   NEW_WORKSPACE_PLAN set    that plan id, status 'active', no trial (an unknown id fails the signup).
//   NEW_WORKSPACE_PLAN unset  a no-card trial of NEW_WORKSPACE_TRIAL_PLAN ('pro', Growth) for
//                             NEW_WORKSPACE_TRIAL_DAYS (14) days, status 'trialing', when the
//                             creating user has never had a trial and owns no workspace that had
//                             one (one trial per person, enforced by the definer under concurrency);
//                             otherwise the lowest plan in the catalogue ('free'), status 'active',
//                             never the unrestricted 'enterprise' a workspace without a row resolves to.
//                             NEW_WORKSPACE_TRIAL_DAYS=0 disables the trial (the behaviour before phase B).
// The function inserts only when the workspace has no subscription row and
// was created in the last hour, so it can never change an existing workspace.
// Invite joins create no workspace and are never touched. A trial ends through
// the billing lifecycle (lifecycle.ts); a later checkout upgrades the
// provider-less row like any other.

import type { AuthTransaction } from '@/lib/auth/service';

type Env = Record<string, string | undefined>;
const PLAN_ID = /^[a-z][a-z0-9_]{0,31}$/;
export const DEFAULT_TRIAL_PLAN = 'pro';
export const DEFAULT_TRIAL_DAYS = 14;

/** The configured plan id, or null when unset (trial or the lowest plan). A malformed value is a configuration error. */
export function newWorkspacePlan(env: Env = process.env): string | null {
  const raw = env.NEW_WORKSPACE_PLAN?.trim();
  if (!raw) return null;
  if (!PLAN_ID.test(raw)) throw new Error('NEW_WORKSPACE_PLAN must be a plan id such as free or basic');
  return raw;
}

/** The new-workspace trial: plan and days (0 = no trial). Malformed values are configuration errors. */
export function newWorkspaceTrial(env: Env = process.env): { plan: string; days: number } {
  const plan = env.NEW_WORKSPACE_TRIAL_PLAN?.trim() || DEFAULT_TRIAL_PLAN;
  if (!PLAN_ID.test(plan)) throw new Error('NEW_WORKSPACE_TRIAL_PLAN must be a plan id such as pro');
  const rawDays = env.NEW_WORKSPACE_TRIAL_DAYS?.trim();
  const days = rawDays ? Number(rawDays) : DEFAULT_TRIAL_DAYS;
  if (!Number.isInteger(days) || days < 0 || days > 90) throw new Error('NEW_WORKSPACE_TRIAL_DAYS must be a whole number from 0 to 90');
  return { plan, days };
}

/**
 * Gives a workspace created in this transaction its initial plan (see above). Returns true when a
 * subscription row was created. An unknown plan id fails the transaction, so a misconfigured
 * deployment refuses signups loudly instead of handing out 'enterprise'.
 */
export async function assignInitialPlan(tx: AuthTransaction, accountId: string, userId: string, env: Env = process.env): Promise<boolean> {
  const plan = newWorkspacePlan(env);
  const trial = newWorkspaceTrial(env);
  const rows = plan !== null || trial.days === 0
    ? await tx.$queryRaw<{ assigned: boolean }[]>`SELECT billing_assign_initial_plan(${accountId}::uuid, ${plan}::text) AS assigned`
    : await tx.$queryRaw<{ assigned: boolean }[]>`SELECT billing_assign_initial_plan(${accountId}::uuid, NULL::text, ${userId}::uuid,
        ${trial.plan}::text, ${trial.days}::integer) AS assigned`;
  return rows[0]?.assigned === true;
}
