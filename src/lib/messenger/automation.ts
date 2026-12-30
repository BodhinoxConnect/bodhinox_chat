// v2.3-g: may anything answer this Messenger person by itself now? Asked when a flow starts, at each of its steps, when it goes on after a
// wait, and just before every send. Server only.
import { planIncludes } from '@/lib/billing/feature-gate';
import { messengerAutomationAllowed } from '@/lib/contacts/channel-consent';
import type { TenantTransaction } from '@/lib/db/tenant';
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

/** Whether something automatic may be sent in this chat now: 24 hours from the person's own last message, never longer. */
export async function messengerAutomatedWindowOpen(tx: TenantTransaction, accountId: string, conversationId: string, now: Date = new Date()): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ at: Date | null }[]>`SELECT max(created_at) AS at FROM messages
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer'`;
  return messengerWindow({ lastCustomerAt: row?.at ?? null, sender: 'automated', humanAgentEnabled: false, now }) !== null;
}
