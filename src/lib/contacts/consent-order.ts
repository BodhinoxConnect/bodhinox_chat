/**
 * A customer's STOP and START count in the order they sent them, whatever order their jobs run in: a START that is tried again,
 * run again from Needs review or delivered late never undoes a later STOP. Worker only; both channels, whatever the switches.
 *
 * noteStop keeps when each STOP was sent as a completed `consent_opt_out` row of the message in inbound_action_steps, so it
 * outlives an edit, an unsend and a changed keyword list. The row goes with its message; clearing a chat first copies the time to
 * the consent history when the contact has another chat (inbox/chat-delete-job.ts). Both sides use Meta's time of the message
 * (whole seconds on WhatsApp); at the same time the STOP counts.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { optInAllChannelsTx, setChannelConsent } from './channel-consent';
import { parseResubscribeButtonId } from './consent-settings';

/** `at`: when the message was edited into a STOP. Never throws and never waits long: the opt-out itself must be recorded whatever happens here. */
export async function noteStop(accountId: string, messageId: string, at: Date | null = null): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await tx.$executeRaw`INSERT INTO inbound_action_steps(account_id, message_id, stage, status, context)
        SELECT m.account_id, m.id, 'consent_opt_out', 'completed', jsonb_build_object('at', COALESCE(${at}::timestamptz, m.created_at))
        FROM messages m WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid
        ON CONFLICT(account_id, message_id, stage) DO UPDATE SET context=EXCLUDED.context
          WHERE (inbound_action_steps.context->>'at')::timestamptz < (EXCLUDED.context->>'at')::timestamptz`;
    }, getWorkerPrisma(), { timeoutMs: 5_000 });
  } catch (error) {
    console.error('[consent] stop_time_not_noted', { accountId, messageId, category: error instanceof Error ? error.name : 'Error' });
  }
}

/**
 * Records a START (or a Resubscribe tap), once per message and in one transaction, so a run that dies leaves nothing half done.
 * False: it changes nothing, because the customer sent a STOP after it, somebody opted them out after it (the team, the API, an
 * import, a flow: the consent history), or its message is gone. The caller then sends no answer to it.
 */
export async function recordStart(start: { accountId: string; contactId: string; messageId: string; interactiveReplyId: string | null },
  channel: 'whatsapp' | 'instagram', allChannels: boolean): Promise<boolean> {
  const { accountId, contactId, messageId } = start;
  const channels = allChannels ? ['whatsapp', 'instagram'] : [channel];
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The message before the contact, as clearing a chat locks them. With the contact locked a STOP is either seen below or applied after this.
    const message = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid FOR KEY SHARE`;
    if (!message.length) return false;
    await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`;
    // The STOP a Resubscribe button answers may be of the same second as the tap.
    const later = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND (
      EXISTS (SELECT 1 FROM inbound_action_steps s
        JOIN messages stop ON stop.account_id=s.account_id AND stop.id=s.message_id
        JOIN conversations c ON c.account_id=stop.account_id AND c.id=stop.conversation_id
        WHERE s.account_id=m.account_id AND s.stage='consent_opt_out' AND c.contact_id=${contactId}::uuid AND c.channel=ANY(${channels}::text[])
          AND ((s.context->>'at')::timestamptz > m.created_at OR ((s.context->>'at')::timestamptz = m.created_at
            AND stop.id IS DISTINCT FROM ${parseResubscribeButtonId(start.interactiveReplyId)}::uuid)))
      OR EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=m.account_id AND e.contact_id=${contactId}::uuid AND e.kind='marketing'
        AND e.state='opted_out' AND e.source<>'keyword' AND e.channel=ANY(${[...channels, 'all']}::text[]) AND e.created_at >= m.created_at))`;
    if (later.length) return false;
    const first = await tx.$executeRaw`INSERT INTO inbound_action_steps(account_id, message_id, stage, status) VALUES(${accountId}::uuid, ${messageId}::uuid, 'consent_opt_in', 'completed')
      ON CONFLICT(account_id, message_id, stage) DO UPDATE SET status='completed', last_error=NULL WHERE inbound_action_steps.status<>'completed'`;
    if (!first) return true;
    if (allChannels) await optInAllChannelsTx(tx, accountId, contactId, channel);
    else if (channel === 'instagram') await setChannelConsent(tx, accountId, contactId, channel, 'opted_in', 'keyword');
    else await tx.$executeRaw`UPDATE contacts SET opted_out_at=NULL, opt_out_source=NULL, opted_in_at=now(), opt_in_source='keyword', updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    return true;
  }, getWorkerPrisma());
}
