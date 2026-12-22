/**
 * Saves a number's calling hours and missed-call message (left-a). Runs as the signed-in admin through the app role
 * (RLS: admin writes); touches only its own six columns, so calling itself and the call permission settings stay as
 * they are. The template itself is checked only when the message is switched on or its template changes: one that stopped
 * being valid must never keep an admin from switching the message off or changing the hours, and every send checks it
 * again. The audit row holds the mode, the switch and the template's name, never the message text.
 */
import { withTenant } from '@/lib/db/tenant';
import { getNumberConfig } from '../numbers';
import {
  CallHoursError, loadMissedCallTemplate, missedCallTemplateRefusal, parseCallHoursInput, type CallHoursInput,
} from './call-hours';
import type { CallMember } from './permissions';
import { getCallingState, type CallingState } from './settings';

/** Throws CallHoursError (400) or NoNumberError (another workspace's number: 404). */
export async function setCallHoursSettings(member: CallMember, configId: string, input: CallHoursInput): Promise<CallingState> {
  const values = parseCallHoursInput(input);
  const week = values.week ? JSON.stringify(values.week) : null;
  return withTenant(member, async (tx) => {
    const number = await getNumberConfig(tx, member.accountId, configId);
    const [saved] = await tx.$queryRaw<{ enabled: boolean; name: string | null; language: string | null }[]>`
      SELECT missed_call_message_enabled AS enabled, missed_call_template_name AS name, missed_call_template_language AS language
      FROM whatsapp_call_settings WHERE account_id = ${member.accountId}::uuid AND whatsapp_config_id = ${number.id}::uuid`;
    const unchanged = !!saved?.enabled && saved.name === values.templateName && saved.language === values.templateLanguage;
    if (values.enabled && !unchanged && values.templateName && values.templateLanguage) {
      const template = await loadMissedCallTemplate(tx, member.accountId, values.templateName, values.templateLanguage);
      if (missedCallTemplateRefusal(template, number.waba_id)) throw new CallHoursError('invalid_template');
    }
    await tx.$executeRaw`
      INSERT INTO whatsapp_call_settings (account_id, whatsapp_config_id, call_hours_mode, call_hours, missed_call_message_enabled,
        missed_call_message, missed_call_template_name, missed_call_template_language, updated_by)
      VALUES (${member.accountId}::uuid, ${number.id}::uuid, ${values.mode}, ${week}::jsonb, ${values.enabled},
        ${values.text}, ${values.templateName}, ${values.templateLanguage}, ${member.userId}::uuid)
      ON CONFLICT (account_id, whatsapp_config_id) DO UPDATE SET call_hours_mode = EXCLUDED.call_hours_mode,
        call_hours = EXCLUDED.call_hours, missed_call_message_enabled = EXCLUDED.missed_call_message_enabled,
        missed_call_message = EXCLUDED.missed_call_message, missed_call_template_name = EXCLUDED.missed_call_template_name,
        missed_call_template_language = EXCLUDED.missed_call_template_language, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${member.accountId}::uuid, ${member.userId}::uuid, 'calls.hours_settings', ${number.id},
        ${JSON.stringify({ mode: values.mode, missed_call: values.enabled, template: values.templateName })}::jsonb)`;
    return getCallingState(tx, member.accountId, number.id);
  });
}
