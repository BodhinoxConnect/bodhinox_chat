// Instagram Phase 2 (parity): a person replying from the Instagram app pauses
// the automated replies (AI, flows, automations) on that conversation for
// APP_REPLY_PAUSE_MINUTES, as a reply from our inbox does.
//
// Meta delivers an is_echo webhook for every message the account sends: ones a
// person types in the Instagram app (or Meta Business Suite), and ones this app
// sends (AI, flows, automations, broadcasts, staff from our inbox). The echo can
// be processed before our sender has stored its own row with Meta's message id,
// so at echo time the two cannot be told apart. storeEcho therefore queues this
// check, in the same transaction that stores a new echo row, to run
// ECHO_PAUSE_CHECK_DELAY_MS later. By then every sender of ours has replaced the
// echo row with its own (storeInstagramSentMessage) or deleted it (composer,
// public API, scheduled replies). A comment private reply stores no message row:
// its message id is in its outbound intent (ig_private_reply:<comment id>), so
// it is recognised there. Anything still an external echo after that is a
// person in the Instagram app.
//
// Idempotent: the job is queued only when the echo row is first inserted (a
// replayed webhook inserts nothing), its dedupe key is the conversation and the
// message id, and the pause end is computed from the echo's own time, so a
// re-run sets the same end. A pause until resumed, or a longer running pause,
// is never shortened.
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { markExplicitPause } from '@/lib/inbox/automation-pause';
import { instagramConfig } from './config';
import { INSTAGRAM_ECHO_PAUSE_JOB } from './jobs';

export { INSTAGRAM_ECHO_PAUSE_JOB };

/**
 * How long automated replies stay paused after a person replies from the
 * Instagram app. 60 minutes is one of the inbox pause choices
 * (PAUSE_MINUTES_CHOICES): long enough for a live back-and-forth, short enough
 * that the AI comes back on its own if the person leaves without resuming it.
 */
export const APP_REPLY_PAUSE_MINUTES = 60;

/** How long after the echo the check runs, so our own sends have stored their rows first. */
export const ECHO_PAUSE_CHECK_DELAY_MS = 30_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MID = /^[\x21-\x7e]{1,240}$/;

/** The dedupe key of one echo's check. */
export const echoPauseDedupeKey = (conversationId: string, messageId: string): string =>
  `igechopause:${conversationId}:${messageId}`;

/**
 * Queues the check for a newly stored echo row, inside storeEcho's transaction
 * (so the row and its check commit together). A second queue of the same echo
 * is a no-op.
 */
export async function queueEchoPauseCheck(tx: TenantTransaction, accountId: string, conversationId: string,
  messageId: string, now: Date = new Date()): Promise<void> {
  const payload = JSON.stringify({ accountId, conversationId, messageId });
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${INSTAGRAM_ECHO_PAUSE_JOB},${accountId}::uuid,${payload}::jsonb,${echoPauseDedupeKey(conversationId, messageId)},
      ${new Date(now.getTime() + ECHO_PAUSE_CHECK_DELAY_MS)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

export type EchoPauseOutcome = 'paused' | 'own_send' | 'expired' | 'disabled';

/**
 * The instagram.echo_pause job. 'own_send': the echo was one of ours (or is
 * gone); 'expired': the pause would already have ended (a late job);
 * 'paused': the conversation's automated replies are paused.
 */
export async function runEchoPauseCheck(accountId: string, payload: Record<string, unknown>,
  now: Date = new Date()): Promise<EchoPauseOutcome> {
  const { conversationId, messageId } = payload;
  if (!UUID.test(accountId) || typeof conversationId !== 'string' || !UUID.test(conversationId)
    || typeof messageId !== 'string' || !MID.test(messageId)) throw new Error('Invalid echo pause job');
  if (!instagramConfig()) return 'disabled';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [echo] = await tx.$queryRaw<{ created_at: Date }[]>`SELECT m.created_at FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id AND c.channel='instagram'
      WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.message_id=${messageId}
        AND m.sender_type='agent' AND m.sender_id IS NULL AND m.interactive_payload->'ig'->>'external_echo'='true'
        AND NOT EXISTS (SELECT 1 FROM outbound_intents o WHERE o.account_id=m.account_id
          AND o.idempotency_key LIKE ${`${accountId}:ig_private_reply:%`} AND o.result->>'messageId'=${messageId})`;
    if (!echo) return 'own_send';
    const until = new Date(new Date(echo.created_at).getTime() + APP_REPLY_PAUSE_MINUTES * 60_000);
    if (until.getTime() <= now.getTime()) return 'expired';
    await pauseUntil(tx, accountId, conversationId, until);
    return 'paused';
  }, getWorkerPrisma());
}

/** A person answered outside our inbox: automated replies pause until then. Never shortens a longer pause, nor one until resumed. */
export async function pauseUntil(tx: TenantTransaction, accountId: string, conversationId: string, until: Date): Promise<void> {
  await markExplicitPause(tx);
  await tx.$executeRaw`UPDATE conversations c SET bot_paused=true,
        bot_paused_until=CASE WHEN c.bot_paused AND c.bot_paused_until IS NULL THEN NULL
          ELSE GREATEST(${until}::timestamptz, CASE WHEN c.bot_paused THEN c.bot_paused_until END) END,
        bot_paused_by=CASE WHEN c.bot_paused AND (c.bot_paused_until IS NULL OR c.bot_paused_until>=${until}::timestamptz)
          THEN c.bot_paused_by ELSE NULL END,
        updated_at=now()
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
}
