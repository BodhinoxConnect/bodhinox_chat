/**
 * "Send new chats to the contact's owner" (A03 233): INBOX_TEAM_TOOLS_ENABLED and the workspace setting
 * route_to_contact_owner, both off by default. Worker only, inside applyInboundLifecycle's transaction with the
 * conversation locked: after a tracked chat link, before the routing rules. The caller writes the assignment.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import type { ConversationChannelRef } from './channel-access';
import { eligibleForAssignTo, lockWorkload } from './routing';
import { teamToolsEnabled } from './team-tools';

/** The owner of the chat's contact while owners get new chats here; null otherwise, and with automatic assignment off. */
export async function routedContactOwner(tx: TenantTransaction, accountId: string, conversationId: string): Promise<string | null> {
  if (!teamToolsEnabled()) return null;
  const [row] = await tx.$queryRaw<{ owner_id: string }[]>`SELECT ct.owner_id::text AS owner_id FROM conversations c
    JOIN workspace_inbox_settings s ON s.account_id=c.account_id AND s.route_to_contact_owner AND s.auto_assign_mode<>'off'
    JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND ct.owner_id IS NOT NULL`;
  return row?.owner_id ?? null;
}

/**
 * That owner when they may take this chat now, by the checks of a routing rule: still a member who can answer, access to the
 * channel, not Away or Busy, under their limit, on shift. Null: the routing rules decide. The workload lock keeps two
 * messages at once from both taking the owner's last free place.
 */
export async function readyContactOwner(tx: TenantTransaction, accountId: string, conversationId: string, conversation: ConversationChannelRef): Promise<string | null> {
  const owner = await routedContactOwner(tx, accountId, conversationId);
  if (!owner) return null;
  await lockWorkload(tx, accountId);
  const { eligible } = await eligibleForAssignTo(tx, accountId, { mode: 'member', user_id: owner }, conversation);
  return eligible.has(owner) ? owner : null;
}
