/**
 * v1.1-l: the "every new message" and "new leads" alert choices, behind NOTIFY_ALL_CHATS_ENABLED
 * (server only, web and worker; exactly 'true').
 *
 * Off (the default): the two events are not listed or accepted in the preferences, no inbound message
 * raises them (notifyInboundAlerts returns before any query) and a new workspace's owner gets no stored
 * choice. Choices saved while it was on stay stored and are ignored.
 */
import type { AuthTransaction } from '@/lib/auth/service';
import { ALL_CHATS_NOTIFICATION_EVENTS } from '@/lib/inbox/notify';

export function notifyAllChatsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NOTIFY_ALL_CHATS_ENABLED === 'true';
}

/**
 * A new workspace's owner starts with in-app and browser push on for both events (email stays off): a push
 * without a preview opens the notifications list, so the in-app row must be there. Runs in
 * the auth transaction that creates the workspace, after app.account_id and app.user_id are set and the
 * membership exists; the auth role may insert only these rows (policy auth_owner_seed).
 */
export async function seedOwnerAlertPreferences(tx: AuthTransaction, accountId: string, userId: string): Promise<void> {
  if (!notifyAllChatsEnabled()) return;
  await tx.$executeRaw`
    INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
    SELECT ${accountId}::uuid,${userId}::uuid,e,true,false,true FROM unnest(${[...ALL_CHATS_NOTIFICATION_EVENTS]}::text[]) e
    ON CONFLICT DO NOTHING`;
}
