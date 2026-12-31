import { checkInstagramText, loadInstagramTarget } from '@/lib/channels/sender';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { flowSend } from '@/lib/flows/channel-send';
import { engineSendText } from '@/lib/flows/meta-send';
import { getT } from '@/lib/i18n/translate';
import { InstagramError } from '@/lib/instagram/errors';
import { SendsPausedError } from '@/lib/instagram/send-limits';
import { messengerAutomationRefusal } from '@/lib/messenger/automation';
import { MessengerError } from '@/lib/messenger/errors';
import { checkMessengerSend, MessengerNotSentError } from '@/lib/messenger/sender';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { DEFAULT_TIME_ZONE } from '@/lib/time/default-zone';
import { scheduleFor, workingHoursV2Enabled } from './hours';
import { readInboxSettings } from './inbox-settings';
import { NOTE_BODY_MAX } from './notes';
import { WAIT_CLAIM } from './wait-reply-queue';
import { closedSince, isValidTimeZone, nextWindowKey } from './working-hours';

/**
 * The workspace away message: one free-form text per conversation per
 * off-hours window, sent when a customer writes outside working hours and no
 * bot or flow answered. Runs in the inbound.actions job inside the
 * "away_message" stage checkpoint, right after the customer's message, so
 * WhatsApp's 24-hour service window is open.
 *
 * Once per window: an away_message_sends row is claimed (unique per
 * conversation and window) before the send, and the send goes through an
 * outbound intent keyed by the same window. An ambiguous provider outcome is
 * left for reconciliation and never sent again. Refusals Meta would never see
 * (off, inside hours, bot paused by an agent, disconnected number) are decided
 * before anything is claimed. It goes out from the conversation's own number.
 *
 * Instagram (Stage 2): the same away text and working hours, behind the
 * separate instagram_away_message_enabled switch (off by default). It goes out
 * from the conversation's Instagram account through the Instagram sender, only
 * inside the 24-hour window (automated sends never carry the Human Agent tag);
 * a closed window, an unusable account or text over Instagram's limit is a
 * skip with its reason, decided before anything is claimed.
 *
 * Messenger (v2.3-g): the workspace's own switch and text, only while something may answer there by itself (server switch, plan, no
 * STOP of the contact the chat is on now) and inside the 24 hours; the same skips, decided before anything is claimed.
 *
 * v3.0-c (WORKING_HOURS_V2_ENABLED): the hours are the chat's own (number, team,
 * workspace, minus holidays). A holiday added during a closed stretch, or the
 * switch turned on or off in it, moves the window key, so any claim since the
 * stretch began also counts as sent, whatever the switch says now. With
 * away_reply_mode 'note', a WhatsApp, Instagram or Messenger chat gets the text as one
 * private note, written with the claim, and nothing is sent to the customer.
 */

export type AwayMessageOutcome =
  | 'off' | 'within_hours' | 'window_closed' | 'bot_paused' | 'number_unavailable' | 'already_sent' | 'sent' | 'provider_rejected'
  /** v1.1-i: the contact opted out and the workspace's opt-out stops every automated message. */
  | 'opted_out'
  /** Instagram: the account is disconnected, its token or permission is missing, or Instagram is off. Messenger: the same for its Page. */
  | 'account_unavailable'
  /** The away text is over Instagram's 1000-byte or Messenger's 1,999-character limit. */
  | 'invalid_for_channel'
  /** v3.0-c: written as a private note; the customer got nothing. */
  | 'noted';

export interface AwayMessageInput {
  accountId: string;
  /** Audit identity for the persisted bot message (the job's user). */
  userId: string;
  conversationId: string;
  contactId: string;
  /** messages.id of the customer's message; the service window runs 24 hours from it. */
  messageId: string;
}

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const awayMessageKey = (conversationId: string, windowKey: string) => `away:${conversationId}:${windowKey}`;

export async function sendAwayMessage(input: AwayMessageInput, now: Date = new Date()): Promise<AwayMessageOutcome> {
  const { accountId, conversationId } = input;
  const plan = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const inbound = await tx.$queryRaw<{ created_at: Date }[]>`SELECT created_at FROM messages
      WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${input.messageId}::uuid AND sender_type='customer'`;
    const receivedAt = inbound[0]?.created_at;
    if (!receivedAt || now.getTime() - receivedAt.getTime() >= SERVICE_WINDOW_MS) return { outcome: 'window_closed' as const };
    const settings = await readInboxSettings(tx, accountId);
    const conversation = await tx.conversations.findFirst({
      where: { account_id: accountId, id: conversationId }, select: { whatsapp_config_id: true, channel: true, contact_id: true },
    });
    const instagram = conversation?.channel === 'instagram', messenger = conversation?.channel === 'messenger';
    const text = settings.away_message?.trim().slice(0, 4096) ?? '';
    // Each channel has its own switch over the one away text; Instagram's defaults to off. Messenger has the workspace's (what may
    // answer there at all is asked below).
    if (!(instagram ? settings.instagram_away_message_enabled : settings.away_message_enabled) || !text) return { outcome: 'off' as const };
    // The window the customer wrote in, not when this job happens to run.
    const v2 = workingHoursV2Enabled();
    const schedule = v2 ? await scheduleFor(tx, accountId, { kind: 'conversation', conversationId }) : settings;
    const windowKey = nextWindowKey(schedule, receivedAt);
    if (!windowKey) return { outcome: 'within_hours' as const };
    const since = closedSince(schedule, receivedAt);
    const zone = isValidTimeZone(schedule.timezone) ? schedule.timezone : DEFAULT_TIME_ZONE;
    const prior = since ? await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM away_message_sends
      WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND window_key NOT LIKE ${`${WAIT_CLAIM}%`}
        AND (sent_at AT TIME ZONE ${zone}) >= ${since}::text::timestamp LIMIT 1` : [];
    if (prior.length) return { outcome: 'already_sent' as const };
    // Before the number and Instagram checks: a note sends nothing.
    if (v2 && settings.away_reply_mode === 'note' && (instagram || messenger || conversation?.channel === 'whatsapp'))
      return { outcome: null, text, windowKey, instagram, messenger, contactId: conversation?.contact_id ?? '', note: true };
    if (instagram) {
      // The Instagram account, the 24-hour window and Instagram's text limit,
      // checked before anything is claimed (the send repeats the checks).
      try {
        const target = await loadInstagramTarget(tx, accountId, conversationId);
        checkInstagramText(target, text, { sender: 'automated', now });
        // Backlog 262: Instagram limits the account. Before the claim, so a later message in this closed time still gets the text.
        if (target.sendsPausedUntil && target.sendsPausedUntil > now) return { outcome: 'provider_rejected' as const };
      } catch (error) {
        const refused = instagramRefusal(error);
        if (refused) return { outcome: refused };
        throw error;
      }
      return { outcome: null, text, windowKey, instagram, messenger, contactId: conversation?.contact_id ?? '', note: false };
    }
    if (messenger) {
      try {
        await checkMessengerSend(tx, { accountId, conversationId, sender: 'automated', content: { text } }, now);
      } catch (error) {
        const refused = messengerRefusal(error);
        if (refused) return { outcome: refused };
        throw error;
      }
      return { outcome: null, text, windowKey, instagram, messenger, contactId: conversation?.contact_id ?? '', note: false };
    }
    try {
      if (conversation) assertWhatsAppConversation(conversation);
      const config = await getNumberConfig(tx, accountId, conversation?.whatsapp_config_id ?? null);
      if (isNumberDisconnected(config)) return { outcome: 'number_unavailable' as const };
    } catch (error) {
      if (error instanceof NoNumberError) return { outcome: 'number_unavailable' as const };
      throw error;
    }
    return { outcome: null, text, windowKey, instagram, messenger, contactId: conversation?.contact_id ?? '', note: false };
  }, getWorkerPrisma());
  if (plan.outcome) return plan.outcome;
  // The chat's contact now, not the job's: an admin may have linked the person to another contact since, and a STOP is that contact's.
  const refusal = plan.messenger ? await messengerAutomationRefusal(accountId, plan.contactId) : null;
  if (refusal) return refusal === 'contact_opted_out' ? 'opted_out' : 'off';
  if (await botRepliesPaused(accountId, conversationId)) return 'bot_paused';

  if (plan.note) {
    // The claim and the note commit together: one note per closed stretch, never a claim without its note.
    const body = getT('InboxAwayNote')('body', { text: plan.text }).slice(0, NOTE_BODY_MAX);
    return withTenant({ accountId, role: 'owner' }, async (tx) => {
      const first = await tx.$executeRaw`INSERT INTO away_message_sends(account_id,conversation_id,window_key)
        VALUES(${accountId}::uuid,${conversationId}::uuid,${plan.windowKey}) ON CONFLICT DO NOTHING`;
      if (!first) return 'already_sent';
      await tx.$executeRaw`INSERT INTO conversation_notes(account_id,conversation_id,author_id,body,mentions)
        VALUES(${accountId}::uuid,${conversationId}::uuid,${input.userId}::uuid,${body},'{}'::uuid[])`;
      return 'noted';
    }, getWorkerPrisma());
  }

  const claimed = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO away_message_sends(account_id,conversation_id,window_key)
    VALUES(${accountId}::uuid,${conversationId}::uuid,${plan.windowKey}) ON CONFLICT DO NOTHING`, getWorkerPrisma());
  if (!claimed) return 'already_sent';

  const key = awayMessageKey(conversationId, plan.windowKey);
  const args = { accountId, userId: input.userId, conversationId, contactId: input.contactId, text: plan.text };
  try {
    // Instagram and Messenger: channel-send repeats the window and account checks before its
    // outbound intent, so a refusal there was never sent.
    if (plan.instagram || plan.messenger) await flowSend({ account_id: accountId, conversation_id: conversationId }, key, { kind: 'text', args });
    else await dispatchOnce(accountId, key, () => engineSendText(args));
  } catch (error) {
    // UncertainDispatchError propagates: the stage checkpoint records it for reconciliation.
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return 'provider_rejected';
    if (isConsentSuppressed(error)) return 'opted_out';
    // The pause began between the check and the send (backlog 262).
    if (error instanceof SendsPausedError) return 'provider_rejected';
    const refused = plan.instagram ? instagramRefusal(error) : plan.messenger ? messengerRefusal(error) : null;
    if (refused) return refused;
    throw error;
  }
  return 'sent';
}

/** The outcome of an Instagram check that refused the send (fixed codes only), or null for any other error. */
function instagramRefusal(error: unknown): AwayMessageOutcome | null {
  if (!(error instanceof InstagramError)) return null;
  if (error.code === 'instagram_window_closed') return 'window_closed';
  // Over Instagram's 1000-byte text limit: the shared away text does not fit this channel.
  if (error.code === 'invalid_request') return 'invalid_for_channel';
  // Disconnected, token or permission problems, Instagram off on the deployment, no recipient.
  return 'account_unavailable';
}

/** The outcome of a Messenger check that refused the send (fixed codes only), or null for any other error. */
function messengerRefusal(error: unknown): AwayMessageOutcome | null {
  if (!(error instanceof MessengerError || error instanceof MessengerNotSentError) || error.code === 'save_failed') return null;
  if (error.code === 'messenger_window_closed') return 'window_closed';
  if (error.code === 'text_too_long' || error.code === 'invalid_request') return 'invalid_for_channel';
  return 'account_unavailable';
}
