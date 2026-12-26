// v2.3-e: the email of a backup: after an SMS that certainly failed or could not go (./settle queues it), or at once when the rule has no SMS. The job
// fallback.run with { step: 'email' } asks everything again in the transaction just before the call and sends one email under one key for ever,
// `fallback:<id>:email`. Only an error by which the mail server certainly did not take it counts as failed; after any other one it is unclear, waits in Needs
// review and is never sent again by itself. "Sent" means that our mail server took it: nobody reports a delivery or a bounce.
//
// Consent by purpose. Service (an order notice, a utility template): an address and no block. Marketing: also the shop's own email consent, no unsubscribe and
// no opt-out from the workspace, the unsubscribe link in the text, the weekly limit and the quiet hours. Logs hold ids and codes only.
import { campaignText, emailRefusal } from '@/lib/commerce/email-rules';
import { emailConnected, sendShopMail, unsubscribeToken, unsubscribeUrl, type ShopMail } from '@/lib/commerce/email-send';
import { loadMarketingSettingsTx } from '@/lib/commerce/marketing-settings';
import { suspensionReason } from '@/lib/billing/suspension';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { JobHeldError } from '@/lib/jobs/queue';
import { isStagingRefusal, isUndelivered, mailErrorCode } from '@/lib/notifications/digest';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { checkSendGuard, releaseSendGuard } from '@/lib/send-guard/guard';
import { hasContactDetails } from '@/lib/sms/render';
import type { SmsStatus } from '@/lib/sms/types';
import { MARKETING_LIMIT_CODE } from '@/lib/whatsapp/send-refusal-codes';
import { campaignStop, campaignValues } from './campaign';
import { checkFallback } from './check';
import { emailSlot, fallbackEmailKey } from './email-queue';
import { emailStepOf, sendFallbackEmailEnabled, smsStepOf, type FallbackEmailReason } from './flag';
import { renderFallbackEmail, type FallbackEmailStep, type FallbackValues } from './rule';
import { emailMayFollow, fallbackSmsKey, fallbackTx, settleEmailStep, stopFallbacks, type FallbackStop } from './settle';

/** Null: it ended, or there is nothing to do. */
type Prepared = { send: ShopMail } | { holdUntil: Date } | 'unclear' | null;

/** A name the customer typed at a checkout, with an address of somebody else, must not bring a link or a number into an email of ours. */
const customerTextProblem = (step: FallbackEmailStep, values: Record<string, string>, customer: readonly string[]) => customer.some((name) => {
  const v = step.values[name];
  return !(v?.type === 'field' && (v.value === 'phone' || v.value === 'email')) && hasContactDetails(values[name] ?? '', true);
});

/** Every check, in the order of locks of ./settle: the contact, the SMS, the WhatsApp message, the backup. */
async function prepare(tx: TenantTransaction, accountId: string, id: string): Promise<Prepared> {
  const [contact] = await tx.$queryRaw<{ id: string; email: string | null; phone: string | null; blocked_at: Date | null; opted_out_at: Date | null }[]>`
    SELECT id::text AS id, email, phone, blocked_at, opted_out_at FROM contacts
    WHERE account_id=${accountId}::uuid AND id=(SELECT contact_id FROM message_fallbacks WHERE account_id=${accountId}::uuid AND id=${id}::uuid) FOR KEY SHARE`;
  if (!contact) return null;
  const [sms] = await tx.$queryRaw<{ status: SmsStatus; reason: string | null }[]>`SELECT status, reason_code AS reason FROM sms_messages
    WHERE account_id=${accountId}::uuid AND intent_key=${fallbackSmsKey(id)} FOR SHARE`;
  const checked = await checkFallback(tx, accountId, id, 'email');
  if (!checked) return null;
  const { row, verdict } = checked;
  const [step] = await tx.$queryRaw<{ state: string }[]>`SELECT state FROM message_fallback_steps WHERE account_id=${accountId}::uuid AND fallback_id=${id}::uuid AND channel='email'`;
  if (step && step.state !== 'queued' && step.state !== 'unclear') return null;
  // The send record first: an attempt that may have gone out is never judged, and never made, again.
  const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${fallbackEmailKey(id)}`}`;
  if (intent && intent.status !== 'accepted' && intent.status !== 'failed') return 'unclear';
  if (intent) {
    await settleEmailStep(tx, accountId, id, intent.status === 'accepted' ? 'accepted' : 'failed', intent.status === 'accepted' ? null : 'send_failed');
    return null;
  }
  const email = emailStepOf(row.rule);
  const afterSms = !!smsStepOf(row.rule);
  // After an SMS only ./settle opens this step, in the transaction that ends the SMS.
  if (!email || (afterSms && !step)) return null;
  // An admin's "Send again" cleared the record: from here on it is a new attempt.
  if (step?.state === 'unclear') await tx.$executeRaw`UPDATE message_fallback_steps SET state='queued', reason_code=NULL WHERE account_id=${accountId}::uuid AND fallback_id=${id}::uuid AND channel='email'`;

  const stop = async (reason: FallbackStop | FallbackEmailReason): Promise<null> => { await stopFallbacks(tx, accountId, [id], reason); return null; };
  if (verdict && 'stop' in verdict) return stop(verdict.stop);
  if (!sendFallbackEmailEnabled()) return stop('switched_off');
  if (afterSms && !(sms && emailMayFollow(sms))) return stop(sms?.status === 'accepted' || sms?.status === 'delivered' ? 'sms_sent' : 'interrupted');
  const marketing = row.rule!.marketing || row.reason_code === MARKETING_LIMIT_CODE;
  if (verdict) return { holdUntil: await emailSlot(tx, accountId, marketing, verdict.holdUntil) };
  const over = row.state === 'waiting' ? await campaignStop(tx, accountId, row) : null;
  if (over) return stop(over);

  if (await suspensionReason(tx, accountId)) return stop('workspace_paused');
  const [prefs] = await tx.$queryRaw<{ opted_in_at: Date | null; unsubscribed_at: Date | null }[]>`SELECT opted_in_at, unsubscribed_at FROM shop_email_prefs
    WHERE account_id=${accountId}::uuid AND contact_id=${contact.id}::uuid`;
  const refusal = emailRefusal(contact, prefs ?? null);
  if (refusal && (marketing || refusal === 'contact_blocked' || refusal === 'no_email')) return stop(refusal as FallbackEmailReason);
  // A stop for the whole workspace also ends marketing SMS (lib/sms/consent).
  if (marketing && contact.opted_out_at) return stop('opted_out');
  if (!emailConnected()) return stop('email_not_connected');
  const sender = await loadMarketingSettingsTx(tx, accountId);
  if (!sender.sender_name || !sender.sender_address) return stop('sender_details_required');

  const values = row.source_kind === 'campaign' ? await campaignValues(tx, accountId, contact.id, email.values) : (row.values as FallbackValues | null)?.email;
  const mail = renderFallbackEmail(email, values?.values ?? {});
  if (!mail) return stop('missing_value');
  if (customerTextProblem(email, values?.values ?? {}, values?.customer_values ?? Object.keys(email.values))) return stop('contact_details_in_value');
  if (marketing) {
    // Under the name of the WhatsApp message it replaces: together they take one place in the week.
    const guard = await checkSendGuard({ accountId, contactId: contact.id, phone: contact.phone, category: 'MARKETING', key: row.source_key, source: 'campaign', tx });
    if (guard.kind === 'skip') return stop('marketing_limit');
    if (guard.kind === 'hold') {
      const holdUntil = await emailSlot(tx, accountId, true, guard.until);
      return holdUntil < row.expires_at ? { holdUntil } : stop('expired');
    }
  }
  const [shop] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  const link = marketing ? unsubscribeUrl(shop?.handle ?? null, unsubscribeToken(accountId, contact.id)) : null;
  const text = link ? campaignText({ body: mail.text, senderName: sender.sender_name, senderAddress: sender.sender_address, unsubscribeUrl: link,
    unsubscribeLine: getT('ShopMarketing.email')('unsubscribeLine') }) : `${mail.text}\n`;
  await tx.$executeRaw`INSERT INTO message_fallback_steps(account_id, fallback_id, channel) VALUES(${accountId}::uuid, ${id}::uuid, 'email') ON CONFLICT (fallback_id, channel) DO NOTHING`;
  await tx.$executeRaw`UPDATE message_fallbacks SET state='running' WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND state='waiting'`;
  return { send: { to: contact.email!.trim().toLowerCase(), subject: mail.subject, text, senderName: sender.sender_name, replyTo: sender.reply_to, ...(link ? { unsubscribe: link } : {}) } };
}

/** Its place in the weekly limit goes back when the person certainly got nothing: only one that the backup took itself, after the failure (as releaseRefusedSlot). */
async function releasePlace(accountId: string, id: string): Promise<void> {
  const [row] = await fallbackTx(accountId, (tx) => tx.$queryRaw<{ key: string }[]>`SELECT f.source_key AS key FROM message_fallbacks f
    JOIN message_fallback_steps s ON s.account_id=f.account_id AND s.fallback_id=f.id AND s.channel='email' AND s.state IN ('failed','skipped')
    JOIN send_guard_ledger g ON g.account_id=f.account_id AND g.guard_key=f.source_key AND g.created_at > f.due_at - interval '1 minute'
    WHERE f.account_id=${accountId}::uuid AND f.id=${id}::uuid AND f.state IN ('done','stopped')
      AND NOT EXISTS (SELECT 1 FROM sms_messages m WHERE m.account_id=f.account_id AND m.intent_key=${fallbackSmsKey(id)} AND (m.provider_message_id IS NOT NULL OR m.status NOT IN ('failed','skipped')))
      AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=f.account_id AND starts_with(i.idempotency_key, ${`${accountId}:fallback:${id}:`}) AND strpos(i.idempotency_key, '#reviewed:') > 0)`);
  if (row) await releaseSendGuard(accountId, row.key);
}

export async function sendFallbackEmail(accountId: string, id: string): Promise<void> {
  assertLiveEffects('job');
  const ready = await fallbackTx(accountId, (tx) => prepare(tx, accountId, id));
  if (!ready) return releasePlace(accountId, id);
  const settle = (state: 'accepted' | 'failed' | 'unclear', reason: FallbackEmailReason | null) => fallbackTx(accountId, (tx) => settleEmailStep(tx, accountId, id, state, reason));
  const unclear = async (): Promise<never> => {
    await settle('unclear', 'outcome_unknown');
    console.warn('[fallback] email outcome unknown', { fallbackId: id });
    throw new UncertainDispatchError();
  };
  if (ready === 'unclear') return unclear();
  if ('holdUntil' in ready) throw new JobHeldError(ready.holdUntil);
  let refused: FallbackEmailReason = 'send_failed';
  try {
    await dispatchOnce(accountId, fallbackEmailKey(id), async () => {
      try { await sendShopMail(ready.send); } catch (error) {
        const staging = isStagingRefusal(error);
        if (!staging && !isUndelivered(error)) throw error;
        if (staging) refused = 'staging_refused';
        console.warn('[fallback] email not sent', { fallbackId: id, code: staging ? refused : mailErrorCode(error) });
        throw new NotDispatchedError('The mail server did not take it');
      }
      return { sent: true };
    });
  } catch (error) {
    if (error instanceof UncertainDispatchError) return unclear();
    if (!(error instanceof NotDispatchedError)) throw error;
    await settle('failed', refused);
    return releasePlace(accountId, id);
  }
  await settle('accepted', null);
}
