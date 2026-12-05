// A super admin permanently deletes a workspace from the console. Server only.
//
// No second deletion path: crm_platform_delete_workspace puts the workspace into
// the existing 'closing' state with purge_after = now() (sends stop at once),
// records the order, audits it and queues the existing workspace.purge job in one
// call. The purge job (src/lib/privacy/workspace-purge.ts) then deletes it even
// while WORKSPACE_PURGE_ENABLED is off, because it reads the order from the
// database inside its own transaction. It cannot be undone; the only recovery is
// a database backup.
//
// The admin re-confirms with a current authenticator or recovery code
// (replay-protected checkMfa) and types the workspace's exact name; the database
// compares the name. The preview's refusals and the name are checked before the
// code, so a typo does not use up a one-time code; the database repeats every
// check under its lock. Refusals: unknown_account, demo_workspace, locked_workspace,
// own_workspace, live_subscription, name_mismatch, reason_required, mfa_required,
// mfa_invalid.

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { checkMfa } from '@/lib/auth/mfa';
import { getAuthPrisma } from '@/lib/db/prisma';
import { checkRateLimit } from '@/lib/rate-limit';
import type { PlatformAdmin, PlatformDeletionPreview } from '@/types/platform';
import { PlatformDbError, platformDeleteWorkspace, platformDeletionPreview } from './db';

/** DELETE /api/platform/tenants/:id body. Unknown keys are refused. */
export const deleteWorkspaceSchema = z.strictObject({
  confirmName: z.string().min(1).max(500),
  reason: z.string().trim().min(10).max(1000),
  mfaCode: z.string().trim().max(100),
});
export type DeleteWorkspaceInput = z.infer<typeof deleteWorkspaceSchema>;

export function parseDeleteWorkspace(body: unknown): DeleteWorkspaceInput | null {
  const parsed = deleteWorkspaceSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** The preview plus whether this is the admin's own current workspace (refused). */
export async function workspaceDeletionPreview(admin: PlatformAdmin, accountId: string):
  Promise<(PlatformDeletionPreview & { own_workspace: boolean }) | null> {
  const preview = await platformDeletionPreview(accountId);
  return preview && { ...preview, own_workspace: preview.account_id === admin.accountId };
}

export async function orderWorkspaceDeletion(admin: PlatformAdmin, accountId: string, input: DeleteWorkspaceInput): Promise<{ created: boolean }> {
  // A few code guesses per quarter hour, on top of the console's write limit.
  const limit = await checkRateLimit(`platform:delete-workspace:${admin.userId}`, { limit: 5, windowMs: 15 * 60_000 });
  if (!limit.success) throw new AuthError('Too many requests. Try again shortly.', 429, 'rate_limited');
  if (!input.mfaCode) throw new AuthError('Enter your authenticator or recovery code', 401, 'mfa_required');
  // Refusals the database would raise, before the one-time code is consumed (an existing order answers created=false).
  const preview = await platformDeletionPreview(accountId);
  if (!preview) throw new PlatformDbError('unknown_account');
  if (!preview.ordered) {
    if (preview.is_demo) throw new PlatformDbError('demo_workspace');
    if (preview.deletion_locked) throw new PlatformDbError('locked_workspace');
    if (preview.account_id === admin.accountId) throw new PlatformDbError('own_workspace');
    if (preview.live_subscription) throw new PlatformDbError('live_subscription');
    if (input.confirmName !== preview.name) throw new PlatformDbError('name_mismatch');
  }
  const checked = await getAuthPrisma().$transaction((tx) => checkMfa(tx, admin.userId, input.mfaCode));
  // Every console admin has a verified factor (requirePlatformAdmin); refuse rather than skip the check.
  if (!checked) throw new AuthError('Set up two-step verification to use platform administration', 403, 'mfa_enrollment_required');
  return platformDeleteWorkspace({
    accountId, adminEmail: admin.email, adminUserId: admin.userId, adminAccountId: admin.accountId,
    confirmName: input.confirmName, reason: input.reason,
  });
}
