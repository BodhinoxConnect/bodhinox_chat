/**
 * "This API key expires soon" (v3.2-c, behind API_KEY_EXPIRY_ENABLED). scheduleWork offers one job per workspace and hour
 * for a workspace with a key in its last 7 days (the worker-only SECURITY DEFINER function returns workspace ids only).
 * The job stamps expiry_reminded_for with the date it tells about and alerts the owners and admins in the SAME
 * transaction, so each date is announced once and a renewal with another date re-arms the reminder.
 *
 * The alert holds the key's name and the days left, never its prefix or secret. Nothing here is logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { apiKeyExpiryEnabled } from './flag';

export const API_KEY_EXPIRY_JOB = 'api_keys.expiry_reminders';
const SLOT_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Keys announced per job run; a larger backlog continues in the next hour. */
const BATCH = 50;

/** Returns how many jobs it offered; no query while the switch is off. */
export async function scheduleApiKeyExpiryReminders(now: number = Date.now()): Promise<number> {
  if (!apiKeyExpiryEnabled()) return 0;
  const due = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_api_key_expiry_due_accounts()`;
  const slot = Math.floor(now / SLOT_MS);
  await enqueueTenantJobs(API_KEY_EXPIRY_JOB, {},
    due.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `api-key-expiry:${account_id}:${slot}` })), 2);
  return due.length;
}

/** Announces one workspace's keys that expire soon. Returns how many. */
export async function runApiKeyExpiryReminders(accountId: string): Promise<number> {
  if (!apiKeyExpiryEnabled()) return 0;
  const t = getT('ApiKeyAlert');
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The same condition as crm_api_key_expiry_due_accounts().
    const due = await tx.$queryRaw<{ id: string; name: string; expires_at: Date }[]>`
      UPDATE api_keys SET expiry_reminded_for=expires_at
      WHERE account_id=${accountId}::uuid AND id IN (
        SELECT id FROM api_keys
        WHERE account_id=${accountId}::uuid AND revoked_at IS NULL AND expires_at > now() AND expires_at <= now() + interval '7 days'
          AND expires_at > created_at + interval '7 days' AND expiry_reminded_for IS DISTINCT FROM expires_at
        ORDER BY expires_at, id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, name, expires_at`;
    if (!due.length) return 0;
    const userIds = await workspaceAdmins(tx, accountId);
    for (const key of due) {
      await createNotification(tx, {
        accountId,
        userIds,
        event: 'automation_notice',
        title: t('title', { name: key.name.trim().slice(0, 80) }),
        body: t('text', { days: Math.max(1, Math.ceil((key.expires_at.getTime() - Date.now()) / DAY_MS)) }),
        link: '/settings?tab=api',
        dedupeKey: `api-key-expiring:${key.id}:${key.expires_at.getTime()}`,
      });
    }
    return due.length;
  }, getWorkerPrisma());
}
