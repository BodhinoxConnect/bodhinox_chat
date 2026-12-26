// v2.3-b: one person of an SMS campaign follows their sms_messages row. The send pass (./sms) and a delivery report (lib/sms/reports) both call
// settleSmsRecipient in the transaction that holds the SMS row, so the two never disagree; the campaign's counts move by the trigger on
// broadcast_recipients, only when the status really changes. Kept apart from ./sms, which imports the sender.
import type { TenantTransaction } from '@/lib/db/tenant';
import { SMS_PROVIDER_CODES, SMS_REFUSALS, SMS_RENDER_CODES, type SmsReasonCode, type SmsStatus } from '@/lib/sms/types';
import { SMS_PROVIDER_REFUSED_CODE, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

export type SmsPauseReason = 'token_invalid' | 'payment_issue' | 'template_unavailable' | 'template_changed' | null;
/** Refusals that would meet everybody: the campaign pauses with this pause_reason and nobody is counted as failed. */
export const SMS_PAUSE_REASONS: Partial<Record<SmsReasonCode, SmsPauseReason>> = {
  key_invalid: 'token_invalid', not_connected: 'token_invalid', no_balance: 'payment_issue', account_not_ready: 'payment_issue',
  template_archived: 'template_unavailable', sender_not_registered: 'template_unavailable', entity_not_registered: 'template_unavailable',
  sms_off: null, workspace_paused: null, not_in_plan: null, blocked: null,
};
/** Refusals of the campaign's own template, sender or DLT registration, never of the person. */
export const SMS_CAMPAIGN_FAULTS: readonly SmsReasonCode[] = ['template_mismatch', 'dlt_blocked', 'sender_not_registered', 'entity_not_registered'];
/** Settled before the call, and a retry would end the same: the values are frozen, and who may get it does not change by trying. */
const FINAL_BEFORE_THE_CALL: readonly SmsReasonCode[] = [...SMS_RENDER_CODES, ...SMS_REFUSALS];
const waits = (reason: SmsReasonCode | null) => reason === 'daily_limit' || (!!reason && Object.hasOwn(SMS_PAUSE_REASONS, reason));

/** broadcast_recipients.error_message, for a person who did not get the SMS. */
export const SMS_RECIPIENT_TEXT: Partial<Record<SmsReasonCode, string>> = {
  no_consent: 'No SMS consent on record', opted_out: 'Stopped promotional SMS', contact_blocked: 'Contact is blocked',
  no_phone: 'No Indian mobile number', number_removed: 'The contact was deleted', missing_value: 'A value for the template is missing',
  value_too_long: 'A value is too long for the template', contact_details_in_value: 'A value holds a link or a phone number',
  invalid_number_value: 'A value must hold only digits', invalid_phone_value: 'A value is not a phone number', invalid_email_value: 'A value is not an email address',
  link_not_allowed: 'A link does not go to the allowed address', text_too_long: 'The text with its values is too long', invalid_value: 'A value has characters that cannot be sent',
  do_not_disturb: 'The person is on the do-not-disturb list', invalid_number: 'The number is not valid', phone_unreachable: 'The phone could not be reached',
  spam_blocked: 'The operator blocked the SMS as spam', template_mismatch: 'The operator says the text does not match the DLT template',
  dlt_blocked: 'The operator blocked the SMS (DLT)', rejected: 'The SMS provider refused the SMS', provider_failed: 'The SMS was not delivered',
};
const OTHER = 'The SMS could not be sent';

export interface SmsRecipientOutcome { status: SmsStatus; reason: SmsReasonCode | null; /** Nothing left for this person and the reason is not about them: they stay pending. */ waits: boolean }

/** Brings the campaign's person in line with their SMS. Null when the SMS is not one of a campaign. Never takes back a delivery. Somebody who was
 * cancelled while the call ran shows what became of it: the SMS went out, or may have. */
export async function settleSmsRecipient(tx: TenantTransaction, accountId: string, messageId: string): Promise<SmsRecipientOutcome | null> {
  const [sms] = await tx.$queryRaw<{ status: SmsStatus; reason: SmsReasonCode | null; at_provider: boolean; broadcast_id: string; recipient_id: string; open: boolean }[]>`
    SELECT status, reason_code AS reason, provider_message_id IS NOT NULL AS at_provider, source_ref::text AS broadcast_id, split_part(intent_key, ':', 3) AS recipient_id,
      EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=sms_messages.account_id AND i.idempotency_key=sms_messages.account_id::text || ':' || intent_key
        AND i.status IN ('pending', 'dispatching', 'unknown')) AS open
    FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND source='campaign' AND intent_key LIKE 'broadcast:%' FOR UPDATE`;
  if (!sms) return null;
  const { status, reason } = sms;
  const outcome = { status, reason, waits: status === 'queued' || (!sms.at_provider && (status === 'failed' || status === 'skipped') && waits(reason)) };
  if (outcome.waits) return outcome;
  if (status === 'accepted' || status === 'delivered') {
    const moved = await tx.$executeRaw`UPDATE broadcast_recipients SET status=${status === 'delivered' ? 'delivered' : 'sent'}, sent_at=COALESCE(sent_at, now()),
        delivered_at=CASE WHEN ${status === 'delivered'} THEN COALESCE(delivered_at, now()) ELSE delivered_at END, error_message=NULL, error_code=NULL, outcome_uncertain_at=NULL
      WHERE account_id=${accountId}::uuid AND id=${sms.recipient_id}::uuid AND (status IN ('pending', 'failed', 'cancelled') OR (status='sent' AND ${status === 'delivered'}))`;
    // A campaign that ended with everybody failed now has somebody who got it, as when staff reconcile one as sent.
    if (moved) await tx.$executeRaw`UPDATE broadcasts SET status='sent', updated_at=now() WHERE account_id=${accountId}::uuid AND id=${sms.broadcast_id}::uuid AND status='failed'`;
    return outcome;
  }
  const unclear = status === 'unclear';
  // The campaign's own fault is not final: once it is repaired, "Retry failed" reaches these people. Not while a send record is open: the report
  // may be about an earlier try, and the last one may have gone out.
  const final = !unclear && !!reason && (FINAL_BEFORE_THE_CALL.includes(reason)
    || (status === 'failed' && (SMS_PROVIDER_CODES as readonly string[]).includes(reason) && (sms.open || !SMS_CAMPAIGN_FAULTS.includes(reason))));
  await tx.$executeRaw`UPDATE broadcast_recipients SET status='failed', error_message=${unclear ? UNCERTAIN_SEND_MESSAGE : SMS_RECIPIENT_TEXT[reason ?? 'internal_error'] ?? OTHER},
      error_code=${final ? SMS_PROVIDER_REFUSED_CODE : null}::int, outcome_uncertain_at=CASE WHEN ${unclear} THEN COALESCE(outcome_uncertain_at, now()) END
    WHERE account_id=${accountId}::uuid AND id=${sms.recipient_id}::uuid AND (status IN ('pending', 'sent', 'failed') OR (status='cancelled' AND ${unclear}))`;
  return outcome;
}
