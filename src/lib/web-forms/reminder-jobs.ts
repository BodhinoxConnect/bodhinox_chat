// v2.4-f: the one "finish your form" reminder (job web_forms.reminder, queued with a linked draft by drafts.ts).
//
// Only a draft opened from a signed personal link (a flow button sent inside a conversation) is ever queued, and the
// reminder goes to that conversation only, as free text inside the channel's window: WhatsApp within 23 h of the
// customer's last message, Instagram by checkInstagramText (sender 'automated'). Never a template, never a typed number.
// Every refusal is settled before dispatchOnce; the draft row is claimed ('sending') under the draft's advisory lock
// before anything leaves; the send goes through dispatchOnce with the stable key web_form_reminder:<draftId>, so it is
// sent at most once. An unclear outcome is 'outcome_unknown' and is never sent again automatically (it shows in
// Needs review). While the visitor is still filling the form the job moves itself to updated_at + delay.
// Logs carry ids and codes only: no link, ref or message text.
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { engineSendText } from '@/lib/automations/meta-send';
import { isSuspended } from '@/lib/billing/suspension';
import { appOrigin } from '@/lib/broadcasts/tracking';
import {
  checkInstagramText, ChannelUnavailableError, loadInstagramTarget, sendInstagramText, storeInstagramSentMessage,
  type InstagramSendContext, type InstagramTarget,
} from '@/lib/channels/sender';
import { automatedConsentRefusal } from '@/lib/contacts/send-suppression';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { botPausedSql } from '@/lib/inbox/spam/config';
import { InstagramError } from '@/lib/instagram/errors';
import { dispatchOnce, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { isConsentSuppressed } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '@/lib/whatsapp/numbers';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { WEB_FORM_REMINDER_JOB, webFormReminderKey, webFormsEnabled } from './config';
import { personalFormUrl } from './ref';

/** WhatsApp free text only inside this window after the customer's last message (as the other reminders). */
export const OPEN_WINDOW_MS = 23 * 3_600_000;
/** A job may start this much before its time without being moved again. */
const DUE_SLACK_MS = 60_000;

export interface WebFormReminderPayload { draftId: string }
type Settled = 'sent' | 'skipped' | 'failed' | 'outcome_unknown';
type Plan =
  | { kind: 'done'; result: string | null }
  | { kind: 'whatsapp'; contactId: string; conversationId: string; text: string }
  | { kind: 'instagram'; contactId: string; target: InstagramTarget; text: string; igContext: InstagramSendContext };

interface DraftRow {
  form_id: string; contact_id: string | null; conversation_id: string | null; status: string; expires_at: Date; updated_at: Date;
  reminder_status: string | null; form_status: string; reminder_enabled: boolean; reminder_after_minutes: number;
  reminder_text: string | null; public_key: string;
}

const worker = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** Settle the claimed (or still queued) reminder. A send known to have gone out also replaces outcome_unknown. */
async function settleTx(tx: TenantTransaction, accountId: string, draftId: string, status: Settled, reason: string | null): Promise<string> {
  await tx.$executeRaw`UPDATE web_form_drafts SET reminder_status=${status}, reminder_reason=${reason ? reason.slice(0, 40) : null}
    WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid
      AND (reminder_status IN ('queued','sending') OR (reminder_status='outcome_unknown' AND ${status}::text='sent'))`;
  return reason ?? status;
}

function plan(accountId: string, draftId: string, now: Date): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${webFormReminderKey(draftId)},0))`;
    const [draft] = await tx.$queryRaw<DraftRow[]>`
      SELECT d.form_id::text AS form_id, d.contact_id::text AS contact_id, d.conversation_id::text AS conversation_id, d.status,
        d.expires_at, d.updated_at, d.reminder_status, f.status AS form_status, f.reminder_enabled, f.reminder_after_minutes,
        f.reminder_text, f.public_key
      FROM web_form_drafts d JOIN web_forms f ON f.account_id=d.account_id AND f.id=d.form_id
      WHERE d.account_id=${accountId}::uuid AND d.id=${draftId}::uuid`;
    if (!draft) return { kind: 'done', result: null };
    const done = async (status: Settled, reason: string | null): Promise<Plan> =>
      ({ kind: 'done', result: await settleTx(tx, accountId, draftId, status, reason) });

    // An earlier attempt reached dispatchOnce: its intent decides, never a fresh plan.
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${webFormReminderKey(draftId)}`}`;
    if (intent?.status === 'accepted') return done('sent', null);
    if (draft.reminder_status === 'outcome_unknown') return { kind: 'done', result: null };
    if (intent) return intent.status === 'failed' ? done('failed', 'provider_rejected') : done('outcome_unknown', 'uncertain');
    // 'sending' without an intent: the claim was made but nothing was dispatched, so it is planned again.
    if (draft.reminder_status !== 'queued' && draft.reminder_status !== 'sending') return { kind: 'done', result: null };

    if (!webFormsEnabled()) return done('skipped', 'switch_off');
    if (draft.status === 'finished') return done('skipped', 'finished');
    if (new Date(draft.expires_at).getTime() <= now.getTime()) return done('skipped', 'expired');
    if (draft.form_status !== 'live' || !draft.reminder_enabled || !draft.reminder_text) return done('skipped', 'form_off');
    if (!draft.contact_id || !draft.conversation_id) return done('skipped', 'no_conversation');
    if (await isSuspended(tx, accountId)) return done('skipped', 'workspace_suspended');

    // Still being filled: wait until the delay has passed since the last save.
    const due = new Date(draft.updated_at).getTime() + draft.reminder_after_minutes * 60_000;
    if (draft.reminder_status === 'queued' && due > now.getTime() + DUE_SLACK_MS) {
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
        VALUES(${WEB_FORM_REMINDER_JOB},${accountId}::uuid,${JSON.stringify({ draftId })}::jsonb,
          ${`${webFormReminderKey(draftId)}:${new Date(draft.updated_at).getTime()}`},${new Date(due)})
        ON CONFLICT(dedupe_key) DO NOTHING`;
      return { kind: 'done', result: 'moved' };
    }

    // The conversation the personal link was sent in, and only that one.
    const [conversation] = await tx.$queryRaw<{ id: string; channel: string; whatsapp_config_id: string | null; bot_paused: boolean;
      last_customer_at: Date | null; phone: string | null; wa_user_id: string | null }[]>`
      SELECT c.id::text AS id, c.channel, c.whatsapp_config_id::text AS whatsapp_config_id, ${botPausedSql('c')},
        (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
          AND m.sender_type='customer') AS last_customer_at, ct.phone, ct.wa_user_id
      FROM conversations c JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      WHERE c.account_id=${accountId}::uuid AND c.id=${draft.conversation_id}::uuid AND c.contact_id=${draft.contact_id}::uuid
        AND c.channel IN ('whatsapp','instagram')`;
    if (!conversation) return done('skipped', 'no_conversation');
    if (conversation.bot_paused) return done('skipped', 'bot_paused');
    const text = `${draft.reminder_text}\n${personalFormUrl(appOrigin(), draft.public_key,
      { formId: draft.form_id, contactId: draft.contact_id, conversationId: conversation.id }, now)}`;

    let send: Plan;
    if (conversation.channel === 'instagram') {
      const igContext: InstagramSendContext = { sender: 'automated', now };
      try {
        const target = await loadInstagramTarget(tx, accountId, conversation.id);
        checkInstagramText(target, text, igContext);
        send = { kind: 'instagram', contactId: draft.contact_id, target, text, igContext };
      } catch (error) {
        if (error instanceof InstagramError || error instanceof ChannelUnavailableError) return done('skipped', error.code);
        throw error;
      }
    } else {
      const last = conversation.last_customer_at ? new Date(conversation.last_customer_at).getTime() : NaN;
      if (!Number.isFinite(last) || now.getTime() - last >= OPEN_WINDOW_MS) return done('skipped', 'window_closed');
      if (!resolveContactSendTarget(conversation)) return done('skipped', 'no_address');
      try {
        const config = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id);
        if (isNumberDisconnected(config)) return done('skipped', 'number_unavailable');
      } catch (error) {
        if (error instanceof NoNumberError) return done('skipped', 'number_unavailable');
        throw error;
      }
      send = { kind: 'whatsapp', contactId: draft.contact_id, conversationId: conversation.id, text };
    }

    const refusal = await automatedConsentRefusal(accountId, { contactId: draft.contact_id }, 'automated');
    if (refusal) return done('skipped', refusal === 'Contact is blocked' ? 'blocked' : 'opted_out');

    // Nothing can refuse it any more: claim the row (under the lock) before anything leaves.
    await tx.$executeRaw`UPDATE web_form_drafts SET reminder_status='sending', reminder_reason=NULL
      WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid`;
    return send;
  });
}

/** Run one reminder: 'sent', 'moved', 'uncertain', the reason it was not sent, or null when there was nothing to do. */
export async function handleWebFormReminderJob(accountId: string, { draftId }: WebFormReminderPayload, now = new Date()): Promise<string | null> {
  const p = await plan(accountId, draftId, now);
  if (p.kind === 'done') return p.result;
  const settle = (status: Settled, reason: string | null) => worker(accountId, (tx) => settleTx(tx, accountId, draftId, status, reason));
  const key = webFormReminderKey(draftId);
  try {
    if (p.kind === 'whatsapp') {
      const userId = await resolveAuditUserId(createAdminClient({ accountId, role: 'owner' }), accountId);
      await dispatchOnce(accountId, key, () => engineSendText({ accountId, userId, conversationId: p.conversationId, contactId: p.contactId, text: p.text }));
    } else {
      const sent = await dispatchOnce(accountId, key, () => sendInstagramText(p.target, p.text, p.igContext));
      // Accepted by Meta: the message row is bookkeeping only, and a failure here never re-sends.
      await worker(accountId, (tx) => storeInstagramSentMessage(tx, {
        accountId, conversationId: p.target.conversationId, senderType: 'bot', senderId: null, contentType: 'text',
        contentText: p.text, messageId: sent.messageId,
      })).catch(() => console.warn('[web-forms] instagram reminder not stored', { accountId, draftId }));
    }
  } catch (error) {
    if (error instanceof UncertainDispatchError) return settle('outcome_unknown', 'uncertain');
    if (isConsentSuppressed(error)) return settle('skipped', 'opted_out');
    if (refusedBeforeProvider(error)) return settle('failed', 'refused');
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return settle('failed', 'provider_rejected');
    throw error; // nothing settled: the job's retry decides from the row and the intent
  }
  return settle('sent', null);
}
