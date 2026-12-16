/**
 * Task reminders (v1.3-h, behind TASKS_ON_LEADS_ENABLED). scheduleWork offers one tasks.reminders_due job per workspace
 * with a due reminder and minute (the worker-only SECURITY DEFINER function returns workspace ids only). The job stamps
 * reminded_at and creates the notification in the SAME transaction, so a reminder is either fired and notified or
 * neither; SKIP LOCKED and the dedupe key make two workers fire it once.
 *
 * The notification says only that a task is due: no title, note, contact or chat id, so neither push nor email can show
 * a chat its reader may not see. It goes only to someone who can open the task. Nothing here is logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { taskVisibleSql } from './core';
import { tasksOnLeadsEnabled } from './flag';

export const TASK_REMINDERS_JOB = 'tasks.reminders_due';
const SLOT_MS = 60_000;
/** Reminders fired per job run; a larger backlog continues on the next run. */
const FIRE_BATCH = 200;

/** Returns how many jobs it offered; no query while the switch is off. */
export async function scheduleTaskReminders(now: number = Date.now()): Promise<number> {
  if (!tasksOnLeadsEnabled()) return 0;
  const due = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_due_task_reminder_accounts()`;
  const slot = Math.floor(now / SLOT_MS);
  await enqueueTenantJobs(TASK_REMINDERS_JOB, {},
    due.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `task-reminders:${account_id}:${slot}` })), 2);
  return due.length;
}

/** Each task's recipients: the first of assignee, creator, owners and admins who is a member and can see the task. */
const RECIPIENTS = `SELECT id, user_id FROM (
    SELECT tasks.id::text AS id, m.user_id::text AS user_id, rank() OVER (PARTITION BY tasks.id ORDER BY tier.n) AS place
    FROM tasks JOIN account_memberships m ON m.account_id=tasks.account_id
    CROSS JOIN LATERAL (SELECT CASE WHEN m.user_id=tasks.assigned_to THEN 1 WHEN m.user_id=tasks.created_by THEN 2
      WHEN m.role IN ('owner','admin') THEN 3 END AS n) tier
    WHERE tasks.account_id=$1::uuid AND tasks.id=ANY($2::uuid[]) AND tier.n IS NOT NULL AND ${taskVisibleSql('m.user_id', 'm.role')}) ranked
  WHERE place=1`;

/** Fires one workspace's due reminders (see RECIPIENTS for who is told). Returns how many it fired. */
export async function runTaskReminders(accountId: string): Promise<number> {
  if (!tasksOnLeadsEnabled()) return 0;
  const title = getT('Tasks.notification')('title');
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const fired = await tx.$queryRaw<{ id: string; updated_at: Date }[]>`
      UPDATE tasks SET reminded_at=now()
      WHERE account_id=${accountId}::uuid AND id IN (
        SELECT id FROM tasks
        WHERE account_id=${accountId}::uuid AND status='open' AND reminded_at IS NULL AND remind_at <= now()
        ORDER BY remind_at, id LIMIT ${FIRE_BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, updated_at`;
    if (!fired.length) return 0;
    const recipients = await tx.$queryRawUnsafe<{ id: string; user_id: string }[]>(RECIPIENTS, accountId, fired.map((task) => task.id));
    for (const task of fired) {
      const userIds = recipients.filter((r) => r.id === task.id).map((r) => r.user_id);
      if (userIds.length)
        await createNotification(tx, {
          accountId,
          userIds,
          event: 'task_due',
          title,
          link: `/tasks?task=${task.id}`,
          // Not remind_at: a reminder moved away and back to a time that already fired must notify again.
          dedupeKey: `task-due:${task.id}:${task.updated_at.getTime()}`,
        });
    }
    return fired.length;
  }, getWorkerPrisma());
}
