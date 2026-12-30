// v3.3-d: whether a post may be published to an Instagram account. One answer for the status route, the upload and posts
// routes, and the worker, which asks again in the transaction that sets a post to 'publishing'.
import { suspensionReason } from '@/lib/billing/suspension';
import type { TenantTransaction } from '@/lib/db/tenant';
import { igPublishingEnabled, missingScopes, type InstagramFeature } from './config';

/**
 * Fixed codes, also used as a post's reason_code. 'publishing_off': the switch, or a workspace IG_PUBLISHING_ACCOUNTS leaves out. 'workspace_blocked': the demo workspace, or one
 * suspended or closing. 'permission_missing': the account must be connected again to allow posting.
 */
export type PublishBlock = 'publishing_off' | 'workspace_blocked' | 'account_not_found' | 'account_disconnected' | 'token_invalid' | 'permission_missing';

/** What the account itself allows (null: it may publish; or comment, for the first comment of v3.3-e). Does not look at the switch or the workspace. */
export function accountPublishBlock(account: { status: string; scopes: readonly string[] }, feature: InstagramFeature = 'publish'): PublishBlock | null {
  if (account.status === 'disconnected') return 'account_disconnected';
  if (account.status === 'token_invalid') return 'token_invalid';
  // 'permission_missing' as a status is about messages; publishing and comments have their own permission.
  return missingScopes(account.scopes, feature).length ? 'permission_missing' : null;
}

/** The workspace alone: the switch, then demo, suspended and closing workspaces. For uploads, which have no account yet. */
export async function workspacePublishBlock(tx: TenantTransaction, accountId: string): Promise<PublishBlock | null> {
  if (!igPublishingEnabled(accountId)) return 'publishing_off';
  return (await suspensionReason(tx, accountId)) ? 'workspace_blocked' : null;
}

/** Everything, in the caller's tenant transaction (null: a post may be published to this account now). */
export async function publishBlock(tx: TenantTransaction, accountId: string, instagramAccountId: string, feature: InstagramFeature = 'publish'): Promise<PublishBlock | null> {
  const workspace = await workspacePublishBlock(tx, accountId);
  if (workspace) return workspace;
  const [account] = await tx.$queryRaw<{ status: string; scopes: string[] }[]>`SELECT status, scopes FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid`;
  return account ? accountPublishBlock(account, feature) : 'account_not_found';
}
