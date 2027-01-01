import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification, type CreateNotificationResult } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { alertsLastHour, formAlertKind } from '@/lib/whatsapp/forms/alerts';
import { formAlertsEnabled } from '@/lib/whatsapp/forms/alerts-flag';
import type { FormAnswers } from '@/lib/whatsapp/forms/responses';

/** At most this many form alerts in a workspace in an hour (the form is public); the responses page still lists every one. */
export const WEB_FORM_ALERT_HOURLY_CAP = 30;

/**
 * Tell the owners and admins that a web form was filled in, once per response (the automation_notice setting, like a lead
 * from an ad). Runs in the transaction that finishes the draft, so the two commit together; the caller guards it with a
 * savepoint, so that a failing alert never loses the submission. The text names the form only,
 * never the person or an answer: the email digest sends titles.
 */
export async function notifyWebFormFilledTx(tx: TenantTransaction, accountId: string,
  input: { formId: string; formName: string; draftId: string; answers: FormAnswers }): Promise<CreateNotificationResult | null> {
  const userIds = await workspaceAdmins(tx, accountId);
  if (!userIds.length) return null;
  // Backlog 186: the form's own choice, and a low rating instead of "filled in". Off: every form alerts, as before.
  let kind: 'low' | 'filled' = 'filled';
  if (formAlertsEnabled()) {
    const [form] = await tx.$queryRaw<Parameters<typeof formAlertKind>[0][]>`SELECT alert_on, alert_rating_field, alert_rating_max, definition
      FROM web_forms WHERE account_id=${accountId}::uuid AND id=${input.formId}::uuid`;
    const chosen = form && formAlertKind(form, input.answers);
    if (!chosen) return null;
    kind = chosen;
  }
  const prefix = kind === 'low' ? 'web-form-low' : 'web-form';
  if ((await alertsLastHour(tx, accountId, userIds, prefix)) >= WEB_FORM_ALERT_HOURLY_CAP) return null;
  const t = getT('WebForms.notice');
  return createNotification(tx, {
    accountId, userIds, event: 'automation_notice',
    title: kind === 'low' ? getT('FormAlerts.notice')('lowTitle', { form: input.formName }) : t('title', { form: input.formName }),
    body: t('body'),
    link: `/forms/web/${input.formId}?tab=responses`,
    dedupeKey: `${prefix}:${input.draftId}`,
  });
}
