import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification, type CreateNotificationResult } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';

/** At most this many form alerts in a workspace in an hour (the form is public); the responses page still lists every one. */
export const WEB_FORM_ALERT_HOURLY_CAP = 30;

/**
 * Tell the owners and admins that a web form was filled in, once per response (the automation_notice setting, like a lead
 * from an ad). Runs in the transaction that finishes the draft, so the two commit together. The text names the form only,
 * never the person or an answer: the email digest sends titles.
 */
export async function notifyWebFormFilledTx(tx: TenantTransaction, accountId: string,
  input: { formId: string; formName: string; draftId: string }): Promise<CreateNotificationResult | null> {
  const userIds = await workspaceAdmins(tx, accountId);
  if (!userIds.length) return null;
  // Counted over all three channels: a member may have in-app off and email or push on.
  const [recent] = await tx.$queryRaw<{ used: number }[]>`
    SELECT count(DISTINCT dedupe_key)::int AS used FROM (
      SELECT dedupe_key FROM notifications
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'web-form:%' AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_email_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'web-form:%' AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_push_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'web-form:%' AND created_at > now() - interval '1 hour') sent`;
  if ((recent?.used ?? 0) >= WEB_FORM_ALERT_HOURLY_CAP) return null;
  const t = getT('WebForms.notice');
  return createNotification(tx, {
    accountId, userIds, event: 'automation_notice',
    title: t('title', { form: input.formName }),
    body: t('body'),
    link: `/forms/web/${input.formId}?tab=responses`,
    dedupeKey: `web-form:${input.draftId}`,
  });
}
