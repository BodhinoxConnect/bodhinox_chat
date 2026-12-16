/**
 * v1.3-d: one notification a day, or a week on Mondays, with how many flow runs, rule runs and sequence steps failed.
 * Server only, behind AUTOMATION_FAILURE_SUMMARY_ENABLED (failure-summary-flag.ts).
 *
 * The worker queues one automations.failure_summary job per workspace from 09:00 workspace time, later the same local
 * day if it was down; a missed day is not caught up. Nothing is written when nothing failed. Sent once: the job's
 * dedupe key and the notification's (per member) both carry the local day.
 *
 * The text is fixed English plus counts and names a member chose: no customer content, no step error text.
 */
import { addDays, localDay, workspaceTimezone, workspaceZoneOf } from '@/lib/analytics/range';
import { isoWeekday, localParts, zonedWallToUtc } from '@/lib/appointments/time';
import { channelPath } from '@/lib/channels/routes';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { workspaceAdmins } from '@/lib/notifications/emit';
import type { Channel } from '@/types';
import { failureSummaryEnabled } from './failure-summary-flag';

export { failureSummaryEnabled };

export const FAILURE_SUMMARY_JOB = 'automations.failure_summary';
export const FAILURE_SUMMARY_CADENCES = ['off', 'daily', 'weekly'] as const;
export type FailureSummaryCadence = (typeof FAILURE_SUMMARY_CADENCES)[number];
/** Local hour the summary is due, and where its period starts and ends. */
export const SUMMARY_HOUR = 9;
/**
 * The period is read this much earlier than 09:00 to 09:00. A rule run is stored as 'failed' until it finishes, so a
 * run that has just started must not count; shifting both ends leaves that run to the next summary instead of losing it.
 */
export const SUMMARY_SETTLE_MS = 2 * 60_000;

const SCHEDULE_CHECK_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const TOP_ITEMS = 5;
const NAME_CHARS = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The local day a summary is due for at this moment, or null: from 09:00 local, weekly only on Monday. Pure. */
export function summaryDue(cadence: string, timezone: string | null | undefined, now: Date): { localDay: string } | null {
  if (cadence !== 'daily' && cadence !== 'weekly') return null;
  const zone = workspaceZoneOf(timezone);
  const day = localDay(now, zone);
  if (Number(localParts(now, zone).hhmm.slice(0, 2)) < SUMMARY_HOUR) return null;
  return cadence === 'weekly' && isoWeekday(day) !== 1 ? null : { localDay: day };
}

/** 09:00 local on the day back to 09:00 local one day (daily) or seven days (weekly) before. Pure. */
export function summaryWindow(cadence: 'daily' | 'weekly', day: string, timezone: string): { from: Date; to: Date } {
  const days = cadence === 'weekly' ? 7 : 1;
  const at = `${String(SUMMARY_HOUR).padStart(2, '0')}:00`;
  const to = zonedWallToUtc(day, at, timezone) ?? new Date(`${day}T${at}:00Z`);
  return { from: zonedWallToUtc(addDays(day, -days), at, timezone) ?? new Date(to.getTime() - days * DAY_MS), to };
}

export interface FailedItem {
  kind: 'flow' | 'automation' | 'sequence';
  id: string;
  name: string | null;
  channel?: string | null;
  failures: number;
}
export interface FailureCounts { cadence: 'daily' | 'weekly'; items: FailedItem[]; handedOver: number; retried: number }

const FALLBACK_NAME = { flow: 'A flow', automation: 'An automation', sequence: 'A sequence' } as const;
const nameOf = (item: FailedItem) =>
  [...(item.name ?? '').trim()].slice(0, NAME_CHARS).join('').trim() || FALLBACK_NAME[item.kind];
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The log of one failing item, filtered to failures where the page can. */
function itemLink(item: FailedItem): string {
  if (item.kind === 'flow') return `/flows/${item.id}/runs?status=failed`;
  const channel: Channel = item.channel === 'instagram' ? 'instagram' : 'whatsapp';
  return item.kind === 'automation'
    ? `${channelPath(channel, 'automationLogs', item.id)}?status=failed`
    : `/${channel}/sequences/${item.id}`;
}

/** Title, body and link, or null when nothing failed. Pure. */
export function describeFailureSummary({ cadence, items, handedOver, retried }: FailureCounts): { title: string; body: string; link: string } | null {
  const total = (kind?: FailedItem['kind']) =>
    items.reduce((sum, item) => (!kind || item.kind === kind ? sum + item.failures : sum), 0);
  const top = items.filter((item) => item.failures > 0)
    .sort((a, b) => b.failures - a.failures || nameOf(a).localeCompare(nameOf(b)) || a.id.localeCompare(b.id))
    .slice(0, TOP_ITEMS);
  if (!top.length) return null;
  const [flows, rules, steps] = [total('flow'), total('automation'), total('sequence')];
  const handed = handedOver ? ` (${count(handedOver, 'chat', 'chats')} handed to your team)` : '';
  const body = [
    flows && `Flows: ${count(flows, 'failed run', 'failed runs')}${handed}.`,
    rules && `Automations: ${count(rules, 'failed run', 'failed runs')}.`,
    steps && `Sequences: ${count(steps, 'failed step', 'failed steps')}.`,
    retried && `${count(retried, 'flow run was', 'flow runs were')} retried.`,
    `Most failures: ${top.map((item) => `"${nameOf(item)}" (${item.failures})`).join(', ')}.`,
  ].filter(Boolean).join(' ');
  return {
    title: `${count(total(), 'automation failure', 'automation failures')} in the last ${cadence === 'weekly' ? 'week' : 'day'}`,
    body,
    link: itemLink(top[0]),
  };
}

let lastScheduleCheck = 0;
export function resetFailureSummaryScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one job per workspace whose summary is due today. Returns 0 without a query while the switch is off. */
export async function scheduleFailureSummaries(now: number = Date.now(), force = false): Promise<number> {
  if (!failureSummaryEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; cadence: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, cadence, timezone FROM crm_accounts_for_failure_summary()`;
  const entries = rows.flatMap((row) => {
    const due = UUID.test(row.account_id) ? summaryDue(row.cadence, row.timezone, new Date(now)) : null;
    return due ? [{ tenantId: row.account_id, dedupeKey: `failure-summary:${row.account_id}:${due.localDay}` }] : [];
  });
  const queued = await enqueueTenantJobs(FAILURE_SUMMARY_JOB, {}, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

async function countFailures(tx: TenantTransaction, accountId: string, period: { from: Date; to: Date }) {
  const from = new Date(period.from.getTime() - SUMMARY_SETTLE_MS);
  const to = new Date(period.to.getTime() - SUMMARY_SETTLE_MS);
  const flows = await tx.$queryRaw<{ id: string; name: string | null; failures: number; handed: number }[]>`
    SELECT f.id::text AS id, f.name, count(*)::int AS failures,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM flow_run_events e
        WHERE e.account_id=r.account_id AND e.flow_run_id=r.id AND e.event_type='handoff'))::int AS handed
    FROM flow_runs r JOIN flows f ON f.account_id=r.account_id AND f.id=r.flow_id
    WHERE r.account_id=${accountId}::uuid AND r.status='failed'
      AND r.ended_at >= ${from}::timestamptz AND r.ended_at < ${to}::timestamptz
    GROUP BY f.id, f.name`;
  const rules = await tx.$queryRaw<{ id: string; name: string | null; channel: string; failures: number }[]>`
    SELECT a.id::text AS id, a.name, a.channel, count(*)::int AS failures
    FROM automation_logs l JOIN automations a ON a.account_id=l.account_id AND a.id=l.automation_id
    WHERE l.account_id=${accountId}::uuid AND l.status='failed'
      AND l.created_at >= ${from}::timestamptz AND l.created_at < ${to}::timestamptz
    GROUP BY a.id, a.name, a.channel`;
  // updated_at is when a step failed, but merging two contacts also moves it, for every old step of the merged one.
  // Only steps first tried from a day before the period count, so those old failures are not counted again.
  const stepsSince = new Date(from.getTime() - DAY_MS);
  const steps = await tx.$queryRaw<{ id: string; name: string | null; channel: string; failures: number }[]>`
    SELECT q.id::text AS id, q.name, q.channel, count(*)::int AS failures
    FROM sequence_message_sends s JOIN sequences q ON q.account_id=s.account_id AND q.id=s.sequence_id
    WHERE s.account_id=${accountId}::uuid AND s.status='failed'
      AND s.updated_at >= ${from}::timestamptz AND s.updated_at < ${to}::timestamptz
      AND s.created_at >= ${stepsSince}::timestamptz
    GROUP BY q.id, q.name, q.channel`;
  const [replays] = await tx.$queryRaw<{ retried: number }[]>`
    SELECT count(*)::int AS retried FROM audit_logs
    WHERE account_id=${accountId}::uuid AND action='flows.run_replayed'
      AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`;
  const items: FailedItem[] = [
    ...flows.map(({ id, name, failures }) => ({ kind: 'flow' as const, id, name, failures })),
    ...rules.map((row) => ({ kind: 'automation' as const, ...row })),
    ...steps.map((row) => ({ kind: 'sequence' as const, ...row })),
  ];
  return { items, handedOver: flows.reduce((sum, row) => sum + row.handed, 0), retried: replays?.retried ?? 0 };
}

async function readCadence(tx: TenantTransaction, accountId: string): Promise<FailureSummaryCadence> {
  const rows = await tx.$queryRaw<{ failure_summary: FailureSummaryCadence }[]>`
    SELECT failure_summary FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
  return rows[0]?.failure_summary ?? 'off';
}

/** The automations.failure_summary job: counts and notifies owners and admins in one transaction. */
export async function runFailureSummary(accountId: string, now: Date = new Date()): Promise<{ sent: boolean }> {
  if (!failureSummaryEnabled()) return { sent: false };
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // Read again: the choice may have changed since the job was queued.
    const cadence = await readCadence(tx, accountId);
    if (cadence === 'off') return { sent: false };
    const timezone = await workspaceTimezone(tx, accountId);
    const due = summaryDue(cadence, timezone, now);
    if (!due) return { sent: false };
    const text = describeFailureSummary({ cadence, ...await countFailures(tx, accountId, summaryWindow(cadence, due.localDay, timezone)) });
    if (!text) return { sent: false };
    const result = await createNotification(tx, {
      accountId, userIds: await workspaceAdmins(tx, accountId), event: 'automation_summary', ...text,
      dedupeKey: `automation-summary:${due.localDay}`,
    });
    return { sent: result.inApp.length > 0 };
  }, getWorkerPrisma());
}

export class FailureSummaryError extends Error {
  constructor() {
    super('invalid_cadence');
    this.name = 'FailureSummaryError';
  }
}

/** Validates a PUT body, exactly { cadence }. Pure. */
export function parseFailureSummaryInput(body: unknown): FailureSummaryCadence {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) throw new FailureSummaryError();
  const cadence = FAILURE_SUMMARY_CADENCES.find((value) => value === (body as { cadence?: unknown }).cadence);
  if (!cadence) throw new FailureSummaryError();
  return cadence;
}

/** Members read the cadence as themselves. */
export function loadFailureSummary(tenant: TenantContext): Promise<FailureSummaryCadence> {
  return withTenant(tenant, (tx) => readCadence(tx, tenant.accountId));
}

/** Saves the cadence as the admin (RLS admin write) with one audit row; the workspace's other alert settings stay. */
export function saveFailureSummary(tenant: TenantContext, cadence: FailureSummaryCadence): Promise<FailureSummaryCadence> {
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO workspace_alert_settings(account_id, failure_summary, updated_by)
      VALUES(${tenant.accountId}::uuid, ${cadence}, ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET failure_summary=EXCLUDED.failure_summary, updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'failure_summary.updated', ${tenant.accountId},
        ${JSON.stringify({ cadence })}::jsonb)`;
    return cadence;
  });
}
