/**
 * Repeated scheduled replies (A04 218, INBOX_SCHEDULE_TOOLS_ENABLED), WhatsApp and Instagram: the worker's side, run by the same
 * inbox.scheduled_replies_due job as the single ones (scheduled-replies.ts, which leaves repeats alone).
 *  - Each message is a row of its own with its own send intent (scheduled-reply:<row id>). The next row is made in the transaction that
 *    ends this one, always ahead of now, so nothing missed is sent later. Series and time are unique, and so is the live row of a chat.
 *  - At most once: the claim moves the row to 'sending' under the chat's lock, and every rule is read again under it just before the
 *    provider call. A claim whose worker vanished is never sent again: its intent says whether it left, may have left, or did not.
 *  - A message that comes up more than REPEAT_LATE_MS after its time is not sent either; the next one is.
 *  - A closed window or a channel that cannot send skips one message; the third in a row ends the repeat. A closed chat, a block, an
 *    opt-out (whatever its strength), Spam, a maker who left or may no longer see the chat, and a failed or unclear send end it at once.
 *    Its maker is told. The last day ends it quietly.
 *  - Stored as a bot message with the holding mark: the customer who waits still counts as waiting. The bot is not paused, a flow goes on.
 *  - Instagram: only the customer's 24 hours, never the Human Agent tag.
 * The text and the contact are never logged.
 */
import { randomUUID } from 'node:crypto';
import { workspaceTimezone } from '@/lib/analytics/range';
import { getEntitlements } from '@/lib/billing/entitlements';
import { isSuspended } from '@/lib/billing/suspension';
import { ChannelUnavailableError, checkInstagramText, loadInstagramTarget, sendInstagramText, type InstagramTarget } from '@/lib/channels/sender';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { InstagramError } from '@/lib/instagram/errors';
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { dispatchWithTransientRetry } from '@/lib/jobs/dispatch-retry';
import { manualRepliesBlockedIn } from '@/lib/platform/lifecycle';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { chatDeletePending } from './chat-delete-guard';
import { HOLDING_MARK } from './holding-mark';
import { REPEAT_STOP_SQL, tellMaker } from './repeat-stops';
import { nextRepeat } from './repeat-times';
import { scheduleToolsEnabled } from './resolve-flags';
import { REPEAT_MAX_SKIPS, type RepeatRule, type RepeatStop } from './schedule-tools-contract';
import { getSessionWindow } from './session';

/** How long after its time a message of a repeat may still go out. */
export const REPEAT_LATE_MS = 15 * 60_000;
/** A claim whose worker vanished is looked at again after this long. */
export const REPEAT_LEASE_MS = 10 * 60_000;
/** Rows handled per job run; the next run continues. */
const RUN_BATCH = 25;

interface Row {
  id: string; conversation_id: string; contact_id: string; user_id: string; channel: string; whatsapp_config_id: string | null;
  created_by_user_id: string | null; content: string; send_at: Date; status: string; attempts: number; claimed_at: Date | null;
  rule: RepeatRule; until: string; wall_date: string; wall_time: string; series_id: string; skipped_in_row: number;
  last_customer_at: Date | null; stop: RepeatStop | null;
}
type Skip = 'window_closed' | 'channel_off';
type Verdict = { go: true; instagram: InstagramTarget | null } | { stop: RepeatStop } | { skip: Skip } | { missed: true };
const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The row with its chat and contact, both locked: the chat first, as everything that closes, merges or deletes it does. */
async function lockRow(tx: TenantTransaction, accountId: string, id: string): Promise<Row | undefined> {
  await tx.$queryRaw`SELECT 1 FROM conversations c WHERE c.account_id=${accountId}::uuid
    AND c.id=(SELECT conversation_id FROM scheduled_replies WHERE account_id=${accountId}::uuid AND id=${id}::uuid) FOR UPDATE`;
  const [held] = await tx.$queryRaw<{ n: number }[]>`SELECT 1 AS n FROM scheduled_replies WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!held) return undefined;
  // Read once both are held, so a change that was waited for is seen.
  const [row] = await tx.$queryRaw<Row[]>`SELECT s.id::text AS id,s.conversation_id::text AS conversation_id,c.contact_id::text AS contact_id,c.user_id::text AS user_id,
      s.channel,c.whatsapp_config_id::text AS whatsapp_config_id,s.created_by_user_id::text AS created_by_user_id,s.content,s.send_at,s.status,s.attempts,s.claimed_at,
      s.repeat_rule AS rule,s.repeat_until::text AS until,to_char(s.repeat_local_at,'YYYY-MM-DD') AS wall_date,to_char(s.repeat_local_at,'HH24:MI') AS wall_time,
      s.series_id::text AS series_id,s.skipped_in_row::int AS skipped_in_row,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer') AS last_customer_at,
      ${REPEAT_STOP_SQL} AS stop
    FROM scheduled_replies s JOIN conversations c ON c.account_id=s.account_id AND c.id=s.conversation_id
    JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE s.account_id=${accountId}::uuid AND s.id=${id}::uuid AND s.repeat_rule IS NOT NULL`;
  return row;
}

/** Every rule for a message whose time has come; the first that fails wins. */
async function decide(tx: TenantTransaction, accountId: string, row: Row, now: Date): Promise<Verdict> {
  if (row.stop) return { stop: row.stop };
  if (now.getTime() - row.send_at.getTime() > REPEAT_LATE_MS) return { missed: true };
  if (await isSuspended(tx, accountId) || await manualRepliesBlockedIn(tx, accountId)) return { skip: 'channel_off' };
  try {
    if (row.channel === 'instagram') {
      if ((await getEntitlements(tx, accountId)).features.instagram !== true) return { skip: 'channel_off' };
      const instagram = await loadInstagramTarget(tx, accountId, row.conversation_id);
      checkInstagramText(instagram, row.content, { sender: 'automated', now });
      return { go: true, instagram };
    }
    if (isNumberDisconnected(await getNumberConfig(tx, accountId, row.whatsapp_config_id))) return { skip: 'channel_off' };
    if (!getSessionWindow(row.last_customer_at?.toISOString() ?? null, now.getTime()).active) return { skip: 'window_closed' };
    return { go: true, instagram: null };
  } catch (error) {
    if (error instanceof InstagramError) return { skip: error.code === 'instagram_window_closed' ? 'window_closed' : 'channel_off' };
    if (error instanceof NoNumberError || error instanceof ChannelUnavailableError) return { skip: 'channel_off' };
    throw error;
  }
}

/** The next message of the repeat, in the transaction that ended this one. None after the last day or while the chat is being deleted. */
async function makeNext(tx: TenantTransaction, accountId: string, row: Row, now: Date, skipped: number): Promise<void> {
  if (await chatDeletePending(tx, accountId, [row.conversation_id], 'delete')) return;
  const next = nextRepeat({ rule: row.rule, until: row.until, last: { date: row.wall_date, time: row.wall_time } }, await workspaceTimezone(tx, accountId), now);
  if (!next) return;
  await tx.$executeRaw`INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,repeat_rule,repeat_until,repeat_local_at,series_id,skipped_in_row)
    VALUES(${accountId}::uuid,${row.conversation_id}::uuid,${row.channel},${row.created_by_user_id}::uuid,${row.content},${next.sendAt},${row.rule},${row.until}::date,
      ${`${next.wall.date} ${next.wall.time}`}::timestamp,${row.series_id}::uuid,${skipped}) ON CONFLICT DO NOTHING`;
}

/** Ends a message that surely did not go out, with what follows: the next one, or the end of the repeat and the maker's alert. */
async function endUnsent(tx: TenantTransaction, accountId: string, row: Row, verdict: Exclude<Verdict, { go: true }>, now: Date): Promise<void> {
  const reason = 'stop' in verdict ? verdict.stop : 'skip' in verdict ? verdict.skip : 'missed';
  await tx.$executeRaw`UPDATE scheduled_replies SET status='skipped',reason_code=${reason} WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
  if ('stop' in verdict) return tellMaker(tx, accountId, row, verdict.stop);
  // What the server missed is not the customer's silence: it neither counts nor starts the count again.
  const skipped = row.skipped_in_row + ('skip' in verdict ? 1 : 0);
  if (skipped >= REPEAT_MAX_SKIPS) return tellMaker(tx, accountId, row, 'skips');
  await makeNext(tx, accountId, row, now, skipped);
}

/** Ends a message that was sent, refused or left unclear. */
async function endTried(tx: TenantTransaction, accountId: string, row: Row, outcome: { sent: string | null } | 'send_failed' | 'unclear', now: Date): Promise<void> {
  if (outcome === 'send_failed') {
    await tx.$executeRaw`UPDATE scheduled_replies SET status='failed',reason_code='send_failed' WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return tellMaker(tx, accountId, row, 'send_failed');
  }
  if (outcome === 'unclear') {
    // The sender may have stored it before something went wrong; otherwise the chat shows it here, for a person to check.
    const [stored] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${row.conversation_id}::uuid
      AND sender_type='bot' AND content_text=${row.content} AND interactive_payload=${JSON.stringify(HOLDING_MARK)}::jsonb AND created_at>=${row.claimed_at}::timestamptz ORDER BY created_at DESC LIMIT 1`;
    const id = stored?.id ?? randomUUID();
    if (!stored) await tx.$executeRaw`INSERT INTO messages(id,account_id,conversation_id,sender_type,content_type,content_text,interactive_payload,status)
      VALUES(${id}::uuid,${accountId}::uuid,${row.conversation_id}::uuid,'bot','text',${row.content},${JSON.stringify(HOLDING_MARK)}::jsonb,'unknown')`;
    await tx.$executeRaw`UPDATE scheduled_replies SET status='unknown',message_id=${id}::uuid WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return tellMaker(tx, accountId, row, 'unclear');
  }
  // The sender stored the message; without it (cleared meanwhile) the row keeps an id that names none.
  const [message] = outcome.sent ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages WHERE account_id=${accountId}::uuid
    AND conversation_id=${row.conversation_id}::uuid AND message_id=${outcome.sent}` : [];
  await tx.$executeRaw`UPDATE scheduled_replies SET status='sent',sent_at=now(),message_id=${message?.id ?? randomUUID()}::uuid WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
  // Closed, blocked and so on while it went out: the ones to come end here.
  if (row.stop) return tellMaker(tx, accountId, row, row.stop);
  await makeNext(tx, accountId, row, now, 0);
}

const intentKey = (id: string) => `scheduled-reply:${id}`;

type Claim = Row & { instagram: InstagramTarget | null };

/** Takes the next row that is due, must end, or was left behind. 'none': nothing to do. 'ended': dealt with here, without a send. */
async function claimNext(accountId: string, now: Date): Promise<Claim | 'none' | 'ended'> {
  const lease = new Date(now.getTime() - REPEAT_LEASE_MS);
  return worker(accountId, async (tx) => {
    const [next] = await tx.$queryRaw<{ id: string }[]>`SELECT s.id::text AS id FROM scheduled_replies s
      JOIN conversations c ON c.account_id=s.account_id AND c.id=s.conversation_id JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      WHERE s.account_id=${accountId}::uuid AND s.repeat_rule IS NOT NULL AND s.status IN ('pending','paused','sending')
        AND CASE s.status WHEN 'sending' THEN s.claimed_at<${lease} WHEN 'pending' THEN s.send_at<=${now} OR ${REPEAT_STOP_SQL} IS NOT NULL ELSE ${REPEAT_STOP_SQL} IS NOT NULL END
      ORDER BY s.send_at,s.id LIMIT 1`;
    if (!next) return 'none';
    const row = await lockRow(tx, accountId, next.id);
    // Another worker, or a person, was quicker.
    if (!row) return 'ended';
    if (row.status === 'sending') {
      if (row.claimed_at && row.claimed_at < lease) await recover(tx, accountId, row, now);
      return 'ended';
    }
    if (row.stop && (row.status === 'pending' || row.status === 'paused')) {
      await endUnsent(tx, accountId, row, { stop: row.stop }, now);
      return 'ended';
    }
    if (row.status !== 'pending' || row.send_at > now) return 'ended';
    const verdict = await decide(tx, accountId, row, now);
    if (!('go' in verdict)) {
      await endUnsent(tx, accountId, row, verdict, now);
      return 'ended';
    }
    await tx.$executeRaw`UPDATE scheduled_replies SET status='sending',claimed_at=${now},attempts=attempts+1 WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return { ...row, status: 'sending', attempts: row.attempts + 1, claimed_at: now, instagram: verdict.instagram };
  });
}

/** A claim whose worker vanished: its intent knows what became of the send. Nothing is sent here, it would be too late. */
async function recover(tx: TenantTransaction, accountId: string, row: Row, now: Date): Promise<void> {
  const [intent] = await tx.$queryRaw<{ status: string; sent: string | null }[]>`SELECT status,result->>'whatsapp_message_id' AS sent FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey(row.id)}`}`;
  if (!intent) return endUnsent(tx, accountId, row, row.stop ? { stop: row.stop } : { missed: true }, now);
  await endTried(tx, accountId, row, intent.status === 'accepted' ? { sent: intent.sent } : intent.status === 'failed' ? 'send_failed' : 'unclear', now);
}

/** Sends a claimed row and ends it. Throws only when the outcome could not be written: the row stays 'sending' for recover(). */
async function sendClaimed(accountId: string, claim: Claim, clock: () => Date): Promise<void> {
  let refused: Exclude<Verdict, { go: true }> | null = null;
  let mayHaveLeft = false, tried = false, left = false, gone = false;
  // The last check, directly before the provider call: every rule again, and the claim is still this worker's.
  const beforeSend = async (): Promise<InstagramTarget | null> => {
    // Set again for another spelling of the number: the sender only tries one after WhatsApp refused the first.
    mayHaveLeft = false;
    const verdict = await worker(accountId, async (tx) => {
      const row = await lockRow(tx, accountId, claim.id);
      if (!row || row.status !== 'sending' || row.attempts !== claim.attempts || row.contact_id !== claim.contact_id) return null;
      return scheduleToolsEnabled() ? decide(tx, accountId, row, clock()) : { missed: true as const };
    });
    if (!verdict || !('go' in verdict)) {
      if (verdict) refused = verdict;
      else gone = true;
      throw new NotDispatchedError('The repeated message is no longer due');
    }
    mayHaveLeft = tried = true;
    return verdict.instagram;
  };
  const provider = async (): Promise<{ whatsapp_message_id: string }> => {
    // A new try after WhatsApp refused the last one for its rate: that one surely did not leave.
    mayHaveLeft = tried = false;
    if (claim.instagram) {
      const { persist } = await import('@/lib/flows/channel-send');
      const target = await beforeSend();
      const sent = await sendInstagramText(target as InstagramTarget, claim.content, { sender: 'automated', now: clock() });
      left = true;
      await persist(accountId, claim.conversation_id, sent, { content_type: 'text', content_text: claim.content, interactive_payload: HOLDING_MARK }, claim.content);
      return { whatsapp_message_id: sent.messageId };
    }
    const { engineSendText } = await import('@/lib/automations/meta-send');
    return engineSendText({ accountId, userId: claim.user_id, conversationId: claim.conversation_id, contactId: claim.contact_id, text: claim.content,
      serviceMessage: true, holding: true, beforeSend: async () => { await beforeSend(); } });
  };
  const send = () => provider().catch((error: unknown) => {
    // The Instagram sender's own check, before the call: nothing left.
    if (error instanceof InstagramError && !left) throw new NotDispatchedError('Instagram refused the repeated message');
    if (mayHaveLeft || refusedBeforeProvider(error)) throw error;
    throw new NotDispatchedError('The repeated message could not be prepared');
  });

  let outcome: { sent: string | null } | 'send_failed' | 'unclear';
  try {
    const result = claim.instagram ? await dispatchOnce(accountId, intentKey(claim.id), send)
      : await dispatchWithTransientRetry(accountId, intentKey(claim.id), send, { source: 'scheduled_reply', conversationId: claim.conversation_id, providerMessageId: (r) => r.whatsapp_message_id });
    outcome = { sent: result.whatsapp_message_id };
  } catch (error) {
    if (error instanceof UncertainDispatchError) outcome = 'unclear';
    else if (refusedBeforeProvider(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)) outcome = 'send_failed';
    // The intent could not be written: whether it left is for recover() to read.
    else throw error;
    console.error('[scheduled repeat] not sent', { accountId, error: error instanceof Error ? error.name : 'unknown' });
  }
  if (gone) return;
  await worker(accountId, async (tx) => {
    const row = await lockRow(tx, accountId, claim.id);
    if (!row || row.status !== 'sending' || row.attempts !== claim.attempts) return;
    // The sender itself refused before the last check, as for a workspace suspended or a number disconnected that moment.
    if (outcome === 'send_failed' && !tried && !refused) {
      const verdict = await decide(tx, accountId, row, clock());
      if (!('go' in verdict)) refused = verdict;
    }
    if (refused && outcome === 'send_failed') await endUnsent(tx, accountId, row, refused, clock());
    else await endTried(tx, accountId, row, outcome, clock());
  });
}

/** Worker: deals with this workspace's repeats that are due or must end, one at a time. Returns how many. Nothing while the switch is off. */
export async function runScheduledRepeats(accountId: string, clock: () => Date = () => new Date()): Promise<number> {
  if (!scheduleToolsEnabled()) return 0;
  let handled = 0;
  for (; handled < RUN_BATCH; handled += 1) {
    const claim = await claimNext(accountId, clock());
    if (claim === 'none') break;
    if (claim !== 'ended') await sendClaimed(accountId, claim, clock);
  }
  return handled;
}
