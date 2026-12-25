/**
 * The one message a number may send after a missed call (left-a), whether the call came in outside its hours or nobody
 * answered. Queued by notifyCall in the transaction that marks the call missed; every rule is checked again here.
 *
 * One message per missed call: the text and the template share one intent key, so whichever path is taken, a retry, a
 * redelivered webhook or a second run cannot send another. Inside the customer's 24-hour window the text goes (or the
 * template when there is no text); outside it only the chosen approved utility template; otherwise nothing. The window is
 * judged by the customer's last message, never by the call. Nothing goes to a contact who opted out or is blocked, or
 * from a number shared with the WhatsApp Business app. An unclear result waits in Needs review and is never sent again
 * by itself. The message text never reaches a log or the job's payload, which holds the call id only.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import { isSuspended, WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { BotRepliesPausedError } from '../bot-pause-error';
import { MetaApiError } from '../meta-api';
import { getNumberConfig, isNumberDisconnected } from '../numbers';
import { TemplateSendRefusedError } from '../template-send-params';
import { resolveContactSendTarget } from '../wa-identity';
import { loadMissedCallTemplate, missedCallTemplateRefusal, templateApproved } from './call-hours';
import { callHoursEnabled } from './flag';

export const MISSED_CALL_MESSAGE_JOB = 'whatsapp.missed_call_message';
const DELAY_SECONDS = 5;
/** A call that ended longer ago than this is not followed up. */
const MAX_AGE_MINUTES = 30;
const WINDOW_MS = 24 * 3_600_000;

export const missedCallMessageKey = (callId: string): string => `missed-call:${callId}`;

/** Same transaction as the missed call; only when the number's message is on. */
export async function queueMissedCallMessage(tx: TenantTransaction, accountId: string, configId: string, callId: string): Promise<void> {
  if (!callHoursEnabled()) return;
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    SELECT ${MISSED_CALL_MESSAGE_JOB}, ${accountId}::uuid, ${JSON.stringify({ callId })}::jsonb, ${`missed-call-message:${callId}`},
      now() + make_interval(secs => ${DELAY_SECONDS}::int), 3
    WHERE EXISTS (SELECT 1 FROM whatsapp_call_settings s WHERE s.account_id = ${accountId}::uuid
      AND s.whatsapp_config_id = ${configId}::uuid AND s.missed_call_message_enabled)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

interface Plan {
  userId: string;
  conversationId: string;
  contactId: string;
  text: string | null;
  template: { name: string; language: string } | null;
}

/** What to send for the call, or null when nothing may be sent. */
async function planMessage(tx: TenantTransaction, accountId: string, callId: string): Promise<Plan | null> {
  const [call] = await tx.$queryRaw<{
    config_id: string; conversation_id: string | null; contact_id: string; phone: string | null; wa_user_id: string | null;
    text: string | null; template_name: string | null; template_language: string | null;
  }[]>`
    SELECT c.whatsapp_config_id::text AS config_id, c.conversation_id::text AS conversation_id, ct.id::text AS contact_id, ct.phone, ct.wa_user_id,
      s.missed_call_message AS text, s.missed_call_template_name AS template_name, s.missed_call_template_language AS template_language
    FROM whatsapp_calls c
    JOIN whatsapp_call_settings s ON s.account_id = c.account_id AND s.whatsapp_config_id = c.whatsapp_config_id
    JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.direction = 'inbound' AND c.status = 'missed'
      AND c.ended_at > now() - make_interval(mins => ${MAX_AGE_MINUTES}::int)
      AND s.calling_enabled AND s.missed_call_message_enabled
      AND ct.opted_out_at IS NULL AND ct.blocked_at IS NULL`;
  if (!call || !resolveContactSendTarget(call)) return null;
  const number = await getNumberConfig(tx, accountId, call.config_id);
  if (isNumberDisconnected(number) || number.coexistence_onboarded_at) return null;
  if (await isSuspended(tx, accountId)) return null;
  // The call's own conversation, else the contact's oldest one on this number.
  const [chat] = await tx.$queryRaw<{ id: string; spam: boolean; last_customer_at: Date | null; read_at: Date }[]>`
    SELECT v.id::text AS id, v.spam_at IS NOT NULL AS spam, now() AS read_at,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id = v.account_id AND m.conversation_id = v.id
        AND m.sender_type = 'customer') AS last_customer_at
    FROM conversations v
    WHERE v.account_id = ${accountId}::uuid AND v.contact_id = ${call.contact_id}::uuid
      AND v.whatsapp_config_id = ${call.config_id}::uuid AND v.channel = 'whatsapp'
    ORDER BY (v.id = ${call.conversation_id}::uuid) DESC NULLS LAST, v.created_at ASC NULLS LAST, v.id LIMIT 1`;
  if (!chat || chat.spam) return null;
  const plan = { userId: number.user_id, conversationId: chat.id, contactId: call.contact_id };
  const open = !!chat.last_customer_at && chat.read_at.getTime() - chat.last_customer_at.getTime() < WINDOW_MS;
  if (open && call.text) return { ...plan, text: call.text, template: null };
  if (!call.template_name || !call.template_language) return null;
  const template = await loadMissedCallTemplate(tx, accountId, call.template_name, call.template_language);
  if (!template || !templateApproved(template) || missedCallTemplateRefusal(template, number.waba_id)) return null;
  return { ...plan, text: null, template: { name: template.name, language: template.language ?? call.template_language } };
}

/** The engine's own refusals, all raised before Meta is asked: recorded as refused, not as an unclear send. */
async function refusalsAreFinal<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof TemplateSendRefusedError || error instanceof BotRepliesPausedError || error instanceof WorkspaceSuspendedError) {
      throw new NotDispatchedError(error.name);
    }
    throw error;
  }
}

export async function runMissedCallMessage(
  accountId: string, callId: string,
  send: { engineSendText: typeof engineSendText; engineSendTemplate: typeof engineSendTemplate } = { engineSendText, engineSendTemplate },
): Promise<'sent_text' | 'sent_template' | 'skipped' | 'refused' | 'uncertain'> {
  const plan = !callHoursEnabled() ? null
    : await withTenant({ accountId, role: 'owner' }, (tx) => planMessage(tx, accountId, callId), getWorkerPrisma());
  let outcome: 'sent_text' | 'sent_template' | 'skipped' | 'refused' | 'uncertain' = 'skipped';
  if (plan) {
    const { text, template, ...to } = plan;
    try {
      await dispatchOnce(accountId, missedCallMessageKey(callId), () => refusalsAreFinal(() => template
        ? send.engineSendTemplate({
          accountId, ...to, templateName: template.name, language: template.language, params: [], bodyValuesOnly: true, serviceMessage: true,
        })
        : send.engineSendText({ accountId, ...to, text: text ?? '', serviceMessage: true })));
      outcome = template ? 'sent_template' : 'sent_text';
    } catch (error) {
      if (error instanceof UncertainDispatchError) outcome = 'uncertain';
      else if (error instanceof MetaApiError || refusedBeforeProvider(error)) outcome = 'refused';
      else throw error;
    }
  }
  console.warn('[calls] missed-call message', { call: callId, outcome });
  return outcome;
}
