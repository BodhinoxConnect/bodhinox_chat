// igp-a: the automation settings of one Instagram account (Instagram › Comments). One setting so far:
// `ignore_thread_replies` (on by default): a reply under another comment starts no flow, rule or AI draft
// (process-webhook.ts, ai-comments.ts).
//
// Any member reads; admins change. The app role may only read the column, so a change is authorised as the member
// (role, plan, this workspace's account) and then written by the worker together with its audit row. It is a plain,
// repeatable setting: no Meta call, no job. While INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED is off both calls are refused.
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import { instagramConfig, instagramIgnoreThreadRepliesEnabled } from './config';
import { asWorker, type InstagramActor } from './connection';
import { InstagramError } from './errors';

export interface AutomationSettingsView { instagramAccountId: string; ignoreThreadReplies: boolean }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Any member. Another workspace's account is not_found. */
export async function getAutomationSettings(actor: InstagramActor, instagramAccountId: string): Promise<AutomationSettingsView> {
  if (!instagramConfig() || !instagramIgnoreThreadRepliesEnabled()) throw new InstagramError('instagram_not_enabled');
  if (!UUID.test(instagramAccountId)) throw new InstagramError('not_found');
  return withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const [account] = await tx.$queryRaw<{ status: string; ignore_thread_replies: boolean }[]>`
      SELECT status, ignore_thread_replies FROM instagram_accounts
      WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!account) throw new InstagramError('not_found');
    if (account.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
    return { instagramAccountId, ignoreThreadReplies: account.ignore_thread_replies };
  });
}

/** Admin: changes the given settings; the others stay as they are. */
export async function updateAutomationSettings(actor: InstagramActor, instagramAccountId: string,
  patch: { ignoreThreadReplies?: boolean }): Promise<AutomationSettingsView> {
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
  // Authorises: switch, plan, and a connected account of this workspace.
  const current = await getAutomationSettings(actor, instagramAccountId);
  const { ignoreThreadReplies } = patch;
  if (ignoreThreadReplies === undefined) return current;
  await asWorker(actor.accountId, async (tx) => {
    const stored = await tx.$executeRaw`UPDATE instagram_accounts SET ignore_thread_replies=${ignoreThreadReplies}
      WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid AND status<>'disconnected'`;
    if (!stored) throw new InstagramError('instagram_account_disconnected');
    await auditTx(tx, actor.accountId, actor.userId, 'instagram.automation_settings.update', instagramAccountId,
      { ignore_thread_replies: ignoreThreadReplies });
  });
  return getAutomationSettings(actor, instagramAccountId);
}
