/**
 * Deal closing-date reminders (v1.3-i): behind TASKS_ON_LEADS_ENABLED, and only for pipelines whose
 * closing_reminder_days an admin has set (pipeline settings; null = off).
 *
 * The worker queues one deals.closing_reminders job per workspace and local day from 09:00 workspace time; a missed day
 * is not caught up. The job creates one deal_closing task per open deal and close date (unique tasks_deal_closing_key on
 * closing_date, so a member moving the due day never causes a second one) and cancels the open ones whose deal is
 * closed, deleted or has another close date; a workspace with such open tasks keeps getting the job after its last
 * reminder is turned off. Those lose their closing_date, so a deal that is reopened or moved back to
 * the date gets a new task; one a member finished or cancelled keeps it and blocks a second. It sends nothing itself: the task's remind_at is now, so tasks.reminders_due
 * notifies the deal's owner once. Nothing here is logged.
 */
import { localDay, workspaceTimezone, workspaceZoneOf } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { PHONE_LIKE } from '@/lib/inbox/masking-apply';
import { getT } from '@/lib/i18n/translate';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { tasksOnLeadsEnabled } from './flag';

export const DEAL_CLOSING_JOB = 'deals.closing_reminders';
/** Local hour the day's tasks are made. */
export const CLOSING_HOUR = 9;
/** Tasks made per transaction; the job repeats until none are left. */
const CLOSING_BATCH = 500;
const MAX_BATCHES = 40;
const SCHEDULE_CHECK_MS = 10 * 60_000;

/** The workspace's local day once it is 09:00 there, else null. Pure. */
export function closingDue(timezone: string | null | undefined, now: Date): { localDay: string } | null {
  const zone = workspaceZoneOf(timezone);
  return Number(localParts(now, zone).hhmm.slice(0, 2)) < CLOSING_HOUR ? null : { localDay: localDay(now, zone) };
}

let lastScheduleCheck = 0;
export function resetDealClosingScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one job per workspace and local day. Returns 0 without a query while the switch is off. */
export async function scheduleDealClosingReminders(now: number = Date.now(), force = false): Promise<number> {
  if (!tasksOnLeadsEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, timezone FROM crm_deal_closing_reminder_accounts()`;
  const entries = rows.flatMap((row) => {
    const due = closingDue(row.timezone, new Date(now));
    return due ? [{ tenantId: row.account_id, dedupeKey: `deal-closing:${row.account_id}:${due.localDay}` }] : [];
  });
  const queued = await enqueueTenantJobs(DEAL_CLOSING_JOB, {}, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

/** The deals.closing_reminders job. Returns how many tasks it made. */
export async function runDealClosingReminders(accountId: string, now: Date = new Date()): Promise<number> {
  if (!tasksOnLeadsEnabled()) return 0;
  const worker = { accountId, role: 'owner' as const };
  const today = await withTenant(worker, async (tx) => {
    await tx.$executeRaw`UPDATE tasks t SET status='cancelled', closing_date=NULL, updated_at=now()
      WHERE t.account_id=${accountId}::uuid AND t.kind='deal_closing' AND t.status='open' AND NOT EXISTS (
        SELECT 1 FROM deals d WHERE d.account_id=t.account_id AND d.id=t.deal_id
          AND COALESCE(d.status,'open')='open' AND d.expected_close_date=t.closing_date)`;
    return localDay(now, await workspaceTimezone(tx, accountId));
  }, getWorkerPrisma());
  const fallbackTitle = getT('Tasks')('dealFallbackTitle');
  let made = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    // The owner is the deal's assignee (deals store a profile id), else whoever made the deal, while a member. A deal titled with a phone number
    // gets a neutral title: task lists never show numbers (listLeadTasks), so masking cannot leak through it. The deal's
    // chat is not linked: every member sees the deal on the board, so every member may see this task.
    const inserted = await withTenant(worker, (tx) => tx.$executeRaw`
      INSERT INTO tasks(kind,title,due_at,closing_date,remind_at,assigned_to,contact_id,deal_id)
      SELECT 'deal_closing', CASE WHEN btrim(d.title)='' OR btrim(d.title) ~ ${PHONE_LIKE.source} THEN ${fallbackTitle}::text ELSE left(btrim(d.title),200) END,
        d.expected_close_date::timestamp AT TIME ZONE 'UTC', d.expected_close_date, now(),
        COALESCE((SELECT m.user_id FROM profiles f JOIN account_memberships m ON m.user_id=f.user_id WHERE f.id=d.assigned_to AND m.account_id=d.account_id),
          (SELECT m.user_id FROM account_memberships m WHERE m.account_id=d.account_id AND m.user_id=d.user_id)),
        d.contact_id, d.id
      FROM deals d JOIN pipelines p ON p.account_id=d.account_id AND p.id=d.pipeline_id
      WHERE d.account_id=${accountId}::uuid AND COALESCE(d.status,'open')='open' AND p.closing_reminder_days IS NOT NULL
        AND d.expected_close_date BETWEEN ${today}::date AND ${today}::date + p.closing_reminder_days::int
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.account_id=d.account_id AND t.deal_id=d.id
          AND t.closing_date=d.expected_close_date AND t.kind='deal_closing')
      ORDER BY d.expected_close_date, d.id LIMIT ${CLOSING_BATCH}
      ON CONFLICT (account_id, deal_id, closing_date) WHERE kind='deal_closing' DO NOTHING`, getWorkerPrisma());
    made += inserted;
    if (inserted < CLOSING_BATCH) break;
  }
  return made;
}
