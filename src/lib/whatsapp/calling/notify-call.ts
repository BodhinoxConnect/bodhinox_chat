/**
 * Call alerts (v2.0-a): 'incoming_call' when a call starts ringing, 'missed_call' when an inbound call ends
 * unanswered (webhook or sweep). Runs inside the caller's worker-role tenant transaction, so the alert
 * commits with the call change. One alert per target per call (dedupe key). Title is a fixed string, body
 * the contact's display name: no phone number, no SDP.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS } from '@/lib/inbox/notify';
import { getT } from '@/lib/i18n/translate';
import { queueMissedCallMessage } from './missed-call-message';
import { queueAutoPermissionRequest } from './permission-job';

export interface CallForNotice {
  id: string;
  accountId: string;
  whatsappConfigId: string;
  contactId: string | null;
  conversationId: string | null;
}

/**
 * The conversation's assignee when they may take calls on this number; otherwise every owner, admin and agent
 * who may (calls.use not restricted for their role, and the number in their channel list).
 */
export async function callTargets(
  tx: TenantTransaction,
  input: { accountId: string; configId: string; conversationId: string | null },
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string; assignee: boolean }[]>`
    SELECT m.user_id::text AS user_id,
      COALESCE(m.user_id = (SELECT c.assigned_agent_id FROM conversations c
        WHERE c.account_id = m.account_id AND c.id = ${input.conversationId}::uuid), false) AS assignee
    FROM account_memberships m
    WHERE m.account_id = ${input.accountId}::uuid
      AND m.role IN ('owner', 'admin', 'agent')
      AND (m.role = 'owner' OR NOT EXISTS (SELECT 1 FROM role_permission_restrictions r
        WHERE r.account_id = m.account_id AND r.role = m.role AND r.permission = 'calls.use'))
      AND member_channel_allows(m.account_id, m.user_id, m.role, 'whatsapp', ${input.configId}::uuid, NULL)
    ORDER BY assignee DESC, m.user_id
    LIMIT ${MAX_NOTIFICATION_RECIPIENTS}`;
  const assignee = rows.find((row) => row.assignee);
  if (assignee) return [assignee.user_id];
  return rows.map((row) => row.user_id);
}

async function contactName(tx: TenantTransaction, accountId: string, contactId: string | null): Promise<string | null> {
  if (!contactId) return null;
  const rows = await tx.$queryRaw<{ name: string | null }[]>`
    SELECT name FROM contacts WHERE account_id = ${accountId}::uuid AND id = ${contactId}::uuid`;
  return rows[0]?.name?.trim() || null;
}

export async function notifyCall(tx: TenantTransaction, input: { kind: 'incoming' | 'missed'; call: CallForNotice }): Promise<void> {
  const { call } = input;
  // v2.0-c: maybe ask for permission to call back (does nothing while outbound calling is off).
  if (input.kind === 'missed') {
    await queueAutoPermissionRequest(tx, call.accountId, call.id);
    // left-a: maybe send the number's missed-call message (does nothing while calling hours are off).
    await queueMissedCallMessage(tx, call.accountId, call.whatsappConfigId, call.id);
  }
  const userIds = await callTargets(tx, { accountId: call.accountId, configId: call.whatsappConfigId, conversationId: call.conversationId });
  if (!userIds.length) return;
  const t = getT('CallNotices');
  await createNotification(tx, {
    accountId: call.accountId,
    userIds,
    event: input.kind === 'incoming' ? 'incoming_call' : 'missed_call',
    title: t(input.kind === 'incoming' ? 'incomingTitle' : 'missedTitle'),
    body: await contactName(tx, call.accountId, call.contactId),
    // v2.0-d repoints this to the call history page.
    link: call.conversationId ? `/inbox?c=${call.conversationId}` : '/contacts',
    dedupeKey: `call:${call.id}:${input.kind}`,
    conversationId: call.conversationId,
    contactId: call.contactId,
    whatsappConfigId: call.whatsappConfigId,
  });
}
