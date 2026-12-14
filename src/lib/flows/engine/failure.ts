// Flow engine: what happens once a run has ended 'failed' (V1 batch A, nothing fails silently).
//
// Called from endRun only, by the one caller whose update moved the run off 'active', so it runs once per
// run. For a chat run: one holding message to the customer (when the window is open and no earlier send
// of this run has an unknown outcome), then the chat is handed to the team exactly like fallbackHandoff
// (status 'pending', bot paused) and a 'handoff' run event is logged. The message goes first because the
// WhatsApp sender refuses once the bot is paused. Every run (event runs too) alerts owners and admins
// (failure-alerts.ts, at most once per flow per hour).
//
// Once only: the holding send's intent key is flow-failed:<runId> (a second attempt can never send
// again; a failed or unknown intent is left as it is for reconciliation, never cleared or retried).
// Never throws. Logs carry ids, codes and error names only, never message text.
// Must not import ./control (control imports this file).
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { resolveHoldingMessage } from '@/lib/ai/holding-message';
import { notifyFlowFailed } from '@/lib/notifications/failure-alerts';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import type { Channel } from '@/lib/channels/capabilities';
import { flowSend } from '../channel-send';
import { windowOpenUntil } from '../conditions/system';
import { type AdminClient, logEvent } from './run';

export type HoldingOutcome = 'sent' | 'window_closed' | 'send_uncertain' | 'bot_paused' | 'no_conversation' | 'send_failed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Intent key prefixes of a run's customer sends (`<account>:<prefix>:<runId>:...`). */
export const RUN_INTENT_PREFIXES = ['flow', 'flow-ai', 'flow-fallback', 'flow-date', 'flow-replay'] as const;

/** The holding message's intent key (dispatchOnce adds the account). */
export const holdingIntentKey = (runId: string) => `flow-failed:${runId}`;

interface ChatRun { accountId: string; runId: string; userId: string; conversationId: string; contactId: string }

/** Send the holding message at most once for this run; never throws. */
export async function sendHoldingOnce(run: ChatRun): Promise<HoldingOutcome> {
  const { accountId, runId, conversationId } = run;
  let state: { channel: Channel; last: Date | null; ad: Date | null; uncertain: boolean } | null;
  try {
    state = await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [conversation] = await tx.$queryRaw<{ channel: string | null }[]>`
        SELECT channel FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
      if (!conversation) return null;
      const [messages] = await tx.$queryRaw<{ last_customer_at: Date | null; ad_referral_at: Date | null }[]>`
        SELECT max(m.created_at) AS last_customer_at,
          max(m.created_at) FILTER (WHERE upper(m.interactive_payload #>> '{ig,referral,source}')='ADS') AS ad_referral_at
        FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer'`;
      // An earlier send of this run whose outcome is unknown: never stack a bot message on top of it.
      const like = RUN_INTENT_PREFIXES.map((prefix) => Prisma.sql`idempotency_key LIKE ${`${accountId}:${prefix}:${runId}:%`}`);
      const uncertain = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND status IN ('unknown','dispatching')
          AND (${Prisma.join(like, ' OR ')}) LIMIT 1`;
      return {
        channel: (conversation.channel === 'instagram' ? 'instagram' : 'whatsapp') as Channel,
        last: messages?.last_customer_at ? new Date(messages.last_customer_at) : null,
        ad: messages?.ad_referral_at ? new Date(messages.ad_referral_at) : null,
        uncertain: uncertain.length > 0,
      };
    }, getWorkerPrisma());
  } catch {
    // Fail safe: without the checks nothing is sent.
    return 'send_uncertain';
  }
  if (!state) return 'no_conversation';
  // WhatsApp's 24-hour window (the WhatsApp sender does not check it); Instagram's sender checks again.
  if (!windowOpenUntil(state.channel, state.last, state.ad, new Date())) return 'window_closed';
  if (state.uncertain) return 'send_uncertain';
  try {
    const text = await resolveHoldingMessage(accountId);
    await flowSend({ account_id: accountId, conversation_id: conversationId }, holdingIntentKey(runId), {
      kind: 'text',
      args: { accountId, userId: run.userId, conversationId, contactId: run.contactId, text },
    });
    return 'sent';
  } catch (error) {
    // Paused by a person (or a pause already owns the chat). Anything else (provider rejection, unknown
    // outcome, channel refusal) is not retried: the intent stays as dispatchOnce left it.
    return error instanceof BotRepliesPausedError ? 'bot_paused' : 'send_failed';
  }
}

/** A run just ended 'failed' (row = the flow_runs row endRun updated). Never throws. */
export async function handleFailedRun(db: AdminClient, row: Record<string, unknown>, reason: string): Promise<void> {
  const runId = typeof row.id === 'string' ? row.id : '';
  try {
    const accountId = row.account_id;
    if (typeof accountId !== 'string' || !UUID.test(accountId) || !UUID.test(runId)) return;
    const conversationId = row.conversation_id;
    const contactId = row.contact_id;
    let handedOff = false;
    if (row.run_kind !== 'event' && typeof conversationId === 'string' && typeof contactId === 'string') {
      const holding = await sendHoldingOnce({
        accountId, runId, conversationId, contactId, userId: typeof row.user_id === 'string' ? row.user_id : '',
      });
      // Same hand-off as fallbackHandoff (after the message: the sender refuses once the bot is paused).
      const { data, error } = await db
        .from('conversations')
        .update({ status: 'pending', bot_paused: true, updated_at: new Date().toISOString() })
        .eq('account_id', accountId)
        .eq('id', conversationId)
        .select('id');
      handedOff = !error && Array.isArray(data) && data.length > 0;
      await logEvent(db, runId, 'handoff', null, { reason: 'run_failed', holding_message: holding });
    }
    if (typeof row.flow_id === 'string') await notifyFlowFailed({ accountId, flowId: row.flow_id, reason, handedOff });
  } catch (error) {
    console.error('[flows] failed run handling failed', { runId, error: error instanceof Error ? error.name : 'unknown' });
  }
}
