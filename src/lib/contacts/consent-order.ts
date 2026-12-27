/**
 * A customer's STOP and START count in the order they sent them, whatever order their jobs run in: a START that is tried again,
 * run again from Needs review or delivered late does not undo a later STOP, and neither does such a STOP undo a later START.
 * In doubt they stay opted out. Worker only; WhatsApp, Instagram and Messenger, whatever the switches.
 *
 * noteStop keeps when each STOP was sent as a completed `consent_opt_out` row of the message in inbound_action_steps, so it
 * outlives an edit, an unsend and a changed keyword list. The row goes with its message; clearing a chat first copies the time to
 * the consent history while the contact is opted out (inbox/chat-delete-job.ts). recordStart keeps a START that opted the contact
 * in as a completed `consent_opt_in` row, with the contact and the channels it opted in: only that row lets a STOP be skipped.
 * Both sides use Meta's time of the message: milliseconds on Instagram and Messenger, whole seconds on WhatsApp, where a STOP counts over every START of its second.
 *
 * Best effort. The opt-out itself is always recorded, but its time is not kept, so an older START that runs after it still opts
 * in, when noteStop reaches its time limit, when a message is edited into a STOP after it was removed, when a worker from before
 * this file handled the STOP, and when the chat is cleared between noting a STOP and recording it. The other way round, an edit
 * into a STOP that is the newest edit of its message counts when it arrives, also when it arrives after a START sent later.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { applyMessengerStop, optInAllChannelsTx, setChannelConsent } from './channel-consent';
import type { ConsentKeyword } from './consent';
import { parseResubscribeButtonId, stopOnAllChannels } from './consent-settings';

export type OrderedChannel = 'whatsapp' | 'instagram' | 'messenger';

/**
 * The channels a STOP or START on `channel` is for. `allChannels` is the workspace's switch (consent-settings.ts): WhatsApp,
 * Instagram and Messenger count for each other then.
 */
export const consentChannels = (channel: OrderedChannel, allChannels: boolean): OrderedChannel[] =>
  allChannels ? ['whatsapp', 'instagram', 'messenger'] : [channel];

/** SQL: when contact `ct` opted out on this channel, null while they are not. */
export const optedOutAt = (channel: OrderedChannel) => (channel === 'whatsapp' ? Prisma.sql`ct.opted_out_at`
  : channel === 'instagram' ? Prisma.sql`ct.instagram_opted_out_at` : Prisma.sql`ct.messenger_opted_out_at`);

/** SQL: when message `m` was a STOP, with its `consent_opt_out` row `s` if it has one. An edit since then makes it later, never earlier. */
export const stopSentAt = Prisma.sql`GREATEST(COALESCE((s.context->>'at')::timestamptz, LEAST(m.created_at, now())), m.edited_by_customer_at)`;

/** `at`: when the message was edited into a STOP. A time ahead of ours counts as now. Never throws and never waits long: the opt-out itself must be recorded whatever happens here. */
export async function noteStop(accountId: string, messageId: string, at: Date | null = null): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await tx.$executeRaw`INSERT INTO inbound_action_steps(account_id, message_id, stage, status, context)
        SELECT m.account_id, m.id, 'consent_opt_out', 'completed', jsonb_build_object('at', LEAST(COALESCE(${at}::timestamptz, m.created_at), now()))
        FROM messages m WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid
        ON CONFLICT(account_id, message_id, stage) DO UPDATE SET context=EXCLUDED.context
          WHERE ${at}::timestamptz IS NOT NULL AND (inbound_action_steps.context->>'at')::timestamptz < (EXCLUDED.context->>'at')::timestamptz`;
    }, getWorkerPrisma(), { timeoutMs: 5_000 });
  } catch (error) {
    console.error('[consent] stop_time_not_noted', { accountId, messageId, category: error instanceof Error ? error.name : 'Error' });
  }
}

/**
 * SQL: a START the contact sent after `at` opted them in on this channel. Its completed row says so; a START that changed nothing
 * has none, and one recorded before the row named its channels proves nothing. It cannot have been sent after it was processed,
 * whatever its own time says.
 */
export const startedAfter = (stop: { accountId: string; contactId: string; messageId: string }, channel: string, at: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM conversations sc JOIN messages sm ON sm.account_id=sc.account_id AND sm.conversation_id=sc.id
    JOIN inbound_action_steps ss ON ss.account_id=sm.account_id AND ss.message_id=sm.id AND ss.stage='consent_opt_in' AND ss.status='completed'
  WHERE sc.account_id=${stop.accountId}::uuid AND sc.contact_id=${stop.contactId}::uuid AND sm.id<>${stop.messageId}::uuid AND sm.edited_by_customer_at IS NULL
    AND sm.created_at > ${at} AND date_trunc('second', sm.created_at) <> ${at} AND date_trunc('second', ss.created_at) > ${at}
    AND ss.context @> ${JSON.stringify({ contact: stop.contactId, channels: [channel] })}::jsonb)`;

/**
 * True: a START sent after this STOP already opted the contact in on every channel the STOP is for, so the STOP is not recorded
 * again and gets no answer. Never throws: without an answer to this the STOP counts.
 */
export async function stopOvertaken(stop: { accountId: string; contactId: string; messageId: string }, channel: OrderedChannel, allChannels: boolean): Promise<boolean> {
  const { accountId, messageId } = stop;
  const started = consentChannels(channel, allChannels).map((name) => startedAfter(stop, name, stopSentAt));
  try {
    const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM messages m
      LEFT JOIN inbound_action_steps s ON s.account_id=m.account_id AND s.message_id=m.id AND s.stage='consent_opt_out'
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND ${Prisma.join(started, ' AND ')}`, getWorkerPrisma(), { timeoutMs: 5_000 });
    return rows.length > 0;
  } catch (error) {
    console.error('[consent] later_start_not_checked', { accountId, messageId, category: error instanceof Error ? error.name : 'Error' });
    return false;
  }
}

/**
 * Records a START (or a Resubscribe tap), once per message and in one transaction, so a run that dies leaves nothing half done.
 * False: it changes nothing, because the customer sent a STOP after it, somebody opted them out after it (the team, the API, an
 * import, a flow: the consent history), or its message is gone. The caller then sends no answer to it.
 */
export async function recordStart(start: { accountId: string; contactId: string; messageId: string; interactiveReplyId: string | null },
  channel: OrderedChannel, allChannels: boolean): Promise<boolean> {
  const { accountId, contactId, messageId } = start;
  const channels = consentChannels(channel, allChannels);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The message before the contact: clearing a chat locks its messages first too (removeMessages). With the contact locked a STOP is either seen below or applied after this.
    const message = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid FOR KEY SHARE`;
    if (!message.length) return false;
    await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`;
    // The STOP a Resubscribe button answers may be of the same second as the tap.
    const later = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND (
      EXISTS (SELECT 1 FROM inbound_action_steps s
        JOIN messages stop ON stop.account_id=s.account_id AND stop.id=s.message_id
        JOIN conversations c ON c.account_id=stop.account_id AND c.id=stop.conversation_id
        WHERE s.account_id=m.account_id AND s.stage='consent_opt_out' AND c.contact_id=${contactId}::uuid AND c.channel=ANY(${channels}::text[])
          AND ((s.context->>'at')::timestamptz > m.created_at OR ((s.context->>'at')::timestamptz IN (m.created_at, date_trunc('second', m.created_at))
            AND stop.id IS DISTINCT FROM ${parseResubscribeButtonId(start.interactiveReplyId)}::uuid)))
      OR EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=m.account_id AND e.contact_id=${contactId}::uuid AND e.kind='marketing'
        AND e.state='opted_out' AND e.source<>'keyword' AND e.channel=ANY(${[...channels, 'all']}::text[]) AND e.created_at >= m.created_at))`;
    if (later.length) return false;
    const first = await tx.$executeRaw`INSERT INTO inbound_action_steps(account_id, message_id, stage, status, context)
      VALUES(${accountId}::uuid, ${messageId}::uuid, 'consent_opt_in', 'completed', ${JSON.stringify({ contact: contactId, channels })}::jsonb)
      ON CONFLICT(account_id, message_id, stage) DO UPDATE SET status='completed', context=EXCLUDED.context, last_error=NULL WHERE inbound_action_steps.status<>'completed'`;
    if (!first) return true;
    if (allChannels) await optInAllChannelsTx(tx, accountId, contactId, channel);
    else if (channel !== 'whatsapp') await setChannelConsent(tx, accountId, contactId, channel, 'opted_in', 'keyword');
    else await tx.$executeRaw`UPDATE contacts SET opted_out_at=NULL, opt_out_source=NULL, opted_in_at=now(), opt_in_source='keyword', updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    return true;
  }, getWorkerPrisma());
}

/**
 * A typed STOP or START on Messenger, in the order they were sent and on every channel when the workspace chose that. False: it
 * changed nothing because of a later START or STOP. A STOP whose message or chat is gone is recorded all the same.
 */
export async function recordMessengerConsent(input: { accountId: string; contactId: string; messageId: string; interactiveReplyId: string | null },
  keyword: ConsentKeyword): Promise<boolean> {
  // First, whatever the settings answer.
  if (keyword === 'opt_out') await noteStop(input.accountId, input.messageId);
  const all = await stopOnAllChannels(input.accountId);
  if (keyword === 'opt_in') return recordStart(input, 'messenger', all);
  if (await stopOvertaken(input, 'messenger', all)) return false;
  await applyMessengerStop(input.accountId, input.contactId, all);
  return true;
}
