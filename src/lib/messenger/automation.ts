// v2.3-g: may anything answer this Messenger person by itself now? Asked when a flow starts, at each of its steps, when it goes on after a
// wait, and just before every send. Server only.
import { planIncludes } from '@/lib/billing/feature-gate';
import { messengerAutomationAllowed } from '@/lib/contacts/channel-consent';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { messengerAutomationEnabled } from './config';
import { messengerWindow } from './window';

export type MessengerAutomationRefusal = 'channel_off' | 'contact_opted_out';

/**
 * Null: it may. 'channel_off': the switch is off or the plan has no Messenger; 'contact_opted_out': the person sent STOP there (or is not
 * this workspace's contact). The plan is read as for Instagram, so the worker does not need the sign-in settings that ownScopeRefusal
 * (flows/channel-section.ts) asks for. A block, a pause and the window are checked where they always were.
 */
export async function messengerAutomationRefusal(accountId: string, contactId: string): Promise<MessengerAutomationRefusal | null> {
  if (!messengerAutomationEnabled() || !(await planIncludes(accountId, 'messenger'))) return 'channel_off';
  return (await messengerAutomationAllowed(accountId, contactId)) ? null : 'contact_opted_out';
}

/** The same for a flow run that goes on: the chat's contact decides, because the person can be linked to another contact after the run failed. */
export async function messengerRunRefusal(run: { account_id: string; contact_id: string | null; conversation_id: string | null }): Promise<MessengerAutomationRefusal | null> {
  const [chat] = run.contact_id && run.conversation_id ? await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<{ contact_id: string }[]>`
    SELECT contact_id::text AS contact_id FROM conversations WHERE account_id=${run.account_id}::uuid AND id=${run.conversation_id}::uuid`, getWorkerPrisma()) : [];
  return chat ? messengerAutomationRefusal(run.account_id, chat.contact_id) : 'channel_off';
}

/** Whether something automatic may be sent in this chat now: 24 hours from the person's own last message, never longer. */
export async function messengerAutomatedWindowOpen(tx: TenantTransaction, accountId: string, conversationId: string, now: Date = new Date()): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ at: Date | null }[]>`SELECT max(created_at) AS at FROM messages
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer'`;
  return messengerWindow({ lastCustomerAt: row?.at ?? null, sender: 'automated', humanAgentEnabled: false, now }) !== null;
}
