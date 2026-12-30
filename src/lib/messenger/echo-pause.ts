// v2.3-g: a person who answers a Messenger chat outside our inbox (Facebook's Page inbox, Meta Business Suite, another app) makes the flows,
// the AI and the away message stand down there for APP_REPLY_PAUSE_MINUTES, as on Instagram (lib/instagram/echo-pause.ts).
//
// Meta names the app that sent a message in its echo (app_id). Ours never gets as far as storeEcho (parse.ts); another app's is somebody
// else's reply, so the chat pauses at once. An echo WITHOUT an app_id may still be of a send of ours whose row is not stored yet: the same
// check as Instagram's runs 30 seconds later. By then our sender has replaced the echo with its own row (composer-send.ts, flows/channel-send.ts).
// A send of ours whose row could not be stored counts as a person's: the bot then waits, which is the safe side. Only a newly stored echo gets here, and the pause ends
// counted from the echo's own time, so a repeated or late delivery sets the same end or nothing. Works with MESSENGER_AUTOMATION_ENABLED
// off too: the pause then holds nothing back.
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { APP_REPLY_PAUSE_MINUTES, ECHO_PAUSE_CHECK_DELAY_MS, pauseUntil, type EchoPauseOutcome } from '@/lib/instagram/echo-pause';
import { messengerEnabled } from './config';
import { MESSENGER_ECHO_PAUSE_JOB } from './jobs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MID = /^[\x21-\x7e]{1,240}$/;
const pauseEnd = (echoAt: Date): Date => new Date(echoAt.getTime() + APP_REPLY_PAUSE_MINUTES * 60_000);

/** Inside the transaction that stored the echo, so the row and its pause (or its check) commit together. `named`: Meta named the sending app. */
export async function pauseForEcho(tx: TenantTransaction, accountId: string, conversationId: string,
  echo: { messageId: string; createdAt: Date; named: boolean }, now: Date = new Date()): Promise<void> {
  if (echo.named) {
    if (pauseEnd(echo.createdAt) > now) await pauseUntil(tx, accountId, conversationId, pauseEnd(echo.createdAt));
    return;
  }
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${MESSENGER_ECHO_PAUSE_JOB},${accountId}::uuid,${JSON.stringify({ accountId, conversationId, messageId: echo.messageId })}::jsonb,
      ${`msgrechopause:${conversationId}:${echo.messageId}`},${new Date(now.getTime() + ECHO_PAUSE_CHECK_DELAY_MS)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** The messenger.echo_pause job: pauses unless the echo turned out to be of a send of ours. Safe to repeat. */
export async function runMessengerEchoPauseCheck(accountId: string, payload: Record<string, unknown>, now: Date = new Date()): Promise<EchoPauseOutcome> {
  const { conversationId, messageId } = payload;
  if (!UUID.test(accountId) || typeof conversationId !== 'string' || !UUID.test(conversationId)
    || typeof messageId !== 'string' || !MID.test(messageId)) throw new Error('Invalid echo pause job');
  if (!messengerEnabled()) return 'disabled';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [echo] = await tx.$queryRaw<{ created_at: Date }[]>`SELECT m.created_at FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id AND c.channel='messenger'
      WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.message_id=${messageId}
        AND m.sender_type='agent' AND m.interactive_payload#>>'{messenger,external_echo}'='true'`;
    if (!echo) return 'own_send';
    const until = pauseEnd(new Date(echo.created_at));
    if (until <= now) return 'expired';
    await pauseUntil(tx, accountId, conversationId, until);
    return 'paused';
  }, getWorkerPrisma());
}
