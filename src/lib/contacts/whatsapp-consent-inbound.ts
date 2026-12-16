// v1.1-h: STOP and START on WhatsApp while WHATSAPP_CONSENT_SETTINGS_ENABLED is on (called by
// src/lib/whatsapp/inbound-actions.ts, worker only).
//
//   1. resolve: built-in words plus the workspace's own (whole message only, opt-out wins), a template
//      quick-reply opt-out, or a tap on the Resubscribe button this workspace sent to this contact.
//   2. recordWhatsAppConsent: local and replay safe, on one channel or on all of them.
//   3. replyToWhatsAppConsent, after the caller ended the contact's flows and queued the webhook: the one confirmation through an outbound intent keyed to the inbound message, inside a stage
//      checkpoint. An unclear result waits for review and is never sent again.
import { engineSendText } from '@/lib/automations/meta-send';
import { isSuspended } from '@/lib/billing/suspension';
import type { DataClient } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { engineSendInteractiveButtons } from '@/lib/flows/meta-send';
import { dispatchOnce, NotDispatchedError } from '@/lib/jobs/dispatch';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { applyConsentAllChannels } from './channel-consent';
import { applyConsentKeyword, consentKeyword, quickReplyOptOut, type ConsentKeyword } from './consent';
import {
  parseResubscribeButtonId,
  RESUBSCRIBE_DEFAULT_LABEL,
  resubscribeButtonId,
  workerWhatsAppConsentSettings,
  type WhatsAppConsentSettings,
} from './consent-settings';

type Stage = <T>(name: string, action: () => Promise<T>) => Promise<T>;

export interface ResolvedWhatsAppConsent {
  keyword: ConsentKeyword | null;
  via: 'keyword' | 'quick_reply' | 'resubscribe_button' | null;
  settings: WhatsAppConsentSettings;
}

/** What the message says about consent. A Resubscribe tap counts whatever the button setting is now, so a delivered button keeps working. */
export async function resolveWhatsAppInboundConsent(input: MessageActionsPayload, text: string): Promise<ResolvedWhatsAppConsent> {
  const settings = await workerWhatsAppConsentSettings(input.accountId);
  if (input.contentType === 'text' && !input.interactiveReplyId) {
    const keyword = consentKeyword(text, { optOut: settings.opt_out_keywords, optIn: settings.opt_in_keywords });
    return { keyword, via: keyword && 'keyword', settings };
  }
  if (input.templateQuickReply) {
    const keyword = quickReplyOptOut(input.contentText, input.interactiveReplyId);
    return { keyword, via: keyword && 'quick_reply', settings };
  }
  const stopMessageId = parseResubscribeButtonId(input.interactiveReplyId);
  if (stopMessageId && await resubscribeTapValid(input.accountId, input.contactId, stopMessageId))
    return { keyword: 'opt_in', via: 'resubscribe_button', settings };
  return { keyword: null, via: null, settings };
}

/**
 * Whether this workspace really sent this contact the button: the id names a message the contact wrote, and a
 * bot message in the same conversation carries exactly that button. Anything else (another workspace, another
 * contact, a made-up id) is an ordinary reply. The stored message is the proof rather than the send record,
 * because send records are deleted after 30 days and the button stays in the customer's chat.
 */
export async function resubscribeTapValid(accountId: string, contactId: string, stopMessageId: string): Promise<boolean> {
  const button = JSON.stringify({ buttons: [{ id: resubscribeButtonId(stopMessageId) }] });
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ ok: boolean }[]>`
    SELECT true AS ok FROM messages m JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE m.account_id=${accountId}::uuid AND m.id=${stopMessageId}::uuid AND m.sender_type='customer' AND c.contact_id=${contactId}::uuid
      AND EXISTS (SELECT 1 FROM messages b WHERE b.account_id=m.account_id AND b.conversation_id=m.conversation_id
        AND b.sender_type='bot' AND b.interactive_payload @> ${button}::jsonb)`, getWorkerPrisma());
  return rows.length > 0;
}

/** Records the consent. Sends nothing, so an unclear confirmation can never hold back what a STOP must do. */
export async function recordWhatsAppConsent(db: DataClient, input: MessageActionsPayload, resolved: ResolvedWhatsAppConsent, stage: Stage): Promise<void> {
  const { keyword } = resolved;
  if (!keyword) return;
  if (keyword === 'opt_out') await recordConsent(db, input, keyword, resolved);
  // Once per message: the job can run again long after (a retry, or an admin's "send again"), and a replayed
  // START must not undo a STOP the customer sent in between. Local writes only, so a failure releases the stage.
  else await stage('consent_opt_in', async () => {
    try {
      await recordConsent(db, input, keyword, resolved);
      return 'recorded';
    } catch {
      throw new NotDispatchedError('Contact consent update failed');
    }
  });
}

/** Sends the workspace's confirmation (if it has one) at most once per inbound message. Call it last: an unclear send throws. */
export async function replyToWhatsAppConsent(input: MessageActionsPayload, { keyword, settings }: ResolvedWhatsAppConsent, stage: Stage): Promise<void> {
  if (!keyword) return;
  const reply = keyword === 'opt_out' ? settings.opt_out_reply : settings.opt_in_reply;
  if (reply) await stage(`consent_reply:${keyword}`, () => sendWhatsAppConsentReply(input, keyword, reply, settings));
}

async function recordConsent(db: DataClient, input: MessageActionsPayload, keyword: ConsentKeyword, { via, settings }: ResolvedWhatsAppConsent): Promise<void> {
  const { accountId, contactId } = input;
  if (settings.all_channels) await applyConsentAllChannels(accountId, contactId, keyword === 'opt_out' ? 'opted_out' : 'opted_in', 'whatsapp');
  else await applyConsentKeyword(db, accountId, contactId, keyword);
  if (via !== 'resubscribe_button') return;
  // opt_in_source stays 'keyword'; this row says it was the button. One per tap, also when the job is replayed.
  const metadata = JSON.stringify({ channel: 'whatsapp', state: 'opted_in', source: 'resubscribe_button', message_id: input.messageId });
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    SELECT ${accountId}::uuid, NULL::uuid, 'contact.consent_changed', ${contactId}::text, ${metadata}::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE account_id=${accountId}::uuid AND action='contact.consent_changed'
      AND resource_id=${contactId}::text AND metadata->>'message_id'=${input.messageId}::text)`, getWorkerPrisma());
}

type SkipCode = 'contact_blocked' | 'workspace_suspended' | 'number_unavailable' | 'provider_rejected' | 'staging_refused';

/**
 * The confirmation, from the conversation's own number. Every refusal is decided before the outbound intent, so
 * it is a skip (consent is already recorded) and never an unclear send. It is a service message: an agent who
 * took over the chat does not hold it back. Logs carry ids and fixed codes, never the text.
 */
export async function sendWhatsAppConsentReply(input: MessageActionsPayload, keyword: ConsentKeyword, reply: string,
  settings: WhatsAppConsentSettings): Promise<'sent' | `skipped:${SkipCode}`> {
  const { accountId, conversationId } = input;
  const skipped = (code: SkipCode) => {
    console.info('[inbound-actions] consent_reply_skipped', { accountId, conversationId, code });
    return `skipped:${code}` as const;
  };
  const refused = await replyRefusal(input);
  if (refused) return skipped(refused);
  const args = { accountId, userId: input.userId, conversationId, contactId: input.contactId, serviceMessage: true as const };
  try {
    await dispatchOnce(accountId, `consent:${input.messageId}:${keyword}`, () => keyword === 'opt_out' && settings.resubscribe_button
      ? engineSendInteractiveButtons({ ...args, bodyText: reply,
        buttons: [{ id: resubscribeButtonId(input.messageId), title: settings.resubscribe_label ?? RESUBSCRIBE_DEFAULT_LABEL }] })
      : engineSendText({ ...args, text: reply }));
  } catch (error) {
    // UncertainDispatchError propagates: the checkpoint records it for review, never a resend.
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return skipped('provider_rejected');
    // dispatchOnce's own "refused before the provider" errors: nothing was sent, so nothing is unclear.
    if (error instanceof NoNumberError) return skipped('number_unavailable');
    if (error instanceof Error && error.name === 'StagingSendRefusedError') return skipped('staging_refused');
    throw error;
  }
  return 'sent';
}

/** Reads only, so a failed read releases the stage and the job retries. */
async function replyRefusal({ accountId, contactId, conversationId }: MessageActionsPayload): Promise<SkipCode | null> {
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const contact = await tx.$queryRaw<{ ok: boolean }[]>`SELECT true AS ok FROM contacts
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND blocked_at IS NULL`;
      if (!contact.length) return 'contact_blocked';
      if (await isSuspended(tx, accountId)) return 'workspace_suspended';
      const conversation = await tx.conversations.findFirst({
        where: { account_id: accountId, id: conversationId }, select: { whatsapp_config_id: true, channel: true },
      });
      if (!conversation) return 'number_unavailable';
      try {
        assertWhatsAppConversation(conversation);
        return isNumberDisconnected(await getNumberConfig(tx, accountId, conversation.whatsapp_config_id)) ? 'number_unavailable' : null;
      } catch (error) {
        if (error instanceof NoNumberError) return 'number_unavailable';
        throw error;
      }
    }, getWorkerPrisma());
  } catch {
    throw new NotDispatchedError('Consent reply checks failed');
  }
}
