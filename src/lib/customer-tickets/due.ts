/**
 * Due and overdue customer tickets (v2.2-e, behind CUSTOMER_TICKETS_ENABLED), modelled on src/lib/tasks/reminders.ts.
 * scheduleWork offers one tickets.due_sweep job per workspace with something to mark and minute (the worker-only SECURITY
 * DEFINER function returns workspace ids only). The job stamps the ticket and creates the notification in the SAME
 * transaction, so an alert is either marked and told or neither; SKIP LOCKED and the dedupe key make two workers tell it
 * once. Changing due_at clears both stamps (core.ts).
 *
 * The notification says only that a ticket is due soon or overdue: no number, subject, contact or chat, so neither push nor
 * email can show a chat its reader may not see. It goes only to someone who can open the ticket. Nothing here is logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { notifyTicketDue } from '@/lib/notifications/emit';
import { ticketVisibleSql } from './core';
import { customerTicketsEnabled } from './flag';
import { TICKET_DUE_ALERT_MINUTES } from './types';

export const TICKET_DUE_JOB = 'tickets.due_sweep';
const SLOT_MS = 60_000;
/** Tickets of each kind marked per job run; a larger backlog continues on the next run. */
const BATCH = 200;

/** Returns how many jobs it offered; no query while the switch is off. */
export async function scheduleTicketDueSweeps(now: number = Date.now()): Promise<number> {
  if (!customerTicketsEnabled()) return 0;
  const due = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM customer_tickets_due_accounts()`;
  const slot = Math.floor(now / SLOT_MS);
  await enqueueTenantJobs(TICKET_DUE_JOB, {},
    due.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `ticket-due:${account_id}:${slot}` })), 2);
  return due.length;
}

/** Each ticket's recipients: the first of assignee, creator, owners and admins who is a member and can see the ticket. */
const RECIPIENTS = `SELECT id, user_id FROM (
    SELECT tickets.id::text AS id, m.user_id::text AS user_id, rank() OVER (PARTITION BY tickets.id ORDER BY tier.n) AS place
    FROM tickets JOIN account_memberships m ON m.account_id=tickets.account_id
    CROSS JOIN LATERAL (SELECT CASE WHEN m.user_id=tickets.assigned_to THEN 1 WHEN m.user_id=tickets.created_by THEN 2
      WHEN m.role IN ('owner','admin') THEN 3 END AS n) tier
    WHERE tickets.account_id=$1::uuid AND tickets.id=ANY($2::uuid[]) AND tier.n IS NOT NULL AND ${ticketVisibleSql('m.user_id', 'm.role')}) ranked
  WHERE place=1`;

type Marked = { id: string; updated_at: Date };

/** Marks and tells one workspace's overdue tickets, then those due soon: within TICKET_DUE_ALERT_MINUTES, or a whole-day due date from that morning on. */
export async function runTicketDueSweep(accountId: string): Promise<{ overdue: number; dueSoon: number }> {
  if (!customerTicketsEnabled()) return { overdue: 0, dueSoon: 0 };
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // A ticket first seen when it is already late gets only the overdue alert.
    const overdue = await tx.$queryRaw<Marked[]>`
      UPDATE tickets SET overdue_marked_at=now(), due_alert_sent_at=COALESCE(due_alert_sent_at, now())
      WHERE account_id=${accountId}::uuid AND id IN (
        SELECT id FROM tickets
        WHERE account_id=${accountId}::uuid AND status IN ('open','pending') AND overdue_marked_at IS NULL AND due_at <= now()
        ORDER BY due_at, id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, updated_at`;
    const dueSoon = await tx.$queryRaw<Marked[]>`
      UPDATE tickets SET due_alert_sent_at=now()
      WHERE account_id=${accountId}::uuid AND id IN (
        SELECT id FROM tickets
        WHERE account_id=${accountId}::uuid AND status IN ('open','pending') AND due_alert_sent_at IS NULL
          AND due_at > now() AND due_at <= now() + interval '24 hours'
          AND COALESCE(due_alert_at, due_at - ${TICKET_DUE_ALERT_MINUTES}::int * interval '1 minute') <= now()
        ORDER BY due_at, id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, updated_at`;
    const marked = [...overdue.map((ticket) => ({ ...ticket, kind: 'overdue' as const })), ...dueSoon.map((ticket) => ({ ...ticket, kind: 'due_soon' as const }))];
    if (marked.length) {
      const recipients = await tx.$queryRawUnsafe<{ id: string; user_id: string }[]>(RECIPIENTS, accountId, marked.map((ticket) => ticket.id));
      for (const ticket of marked)
        await notifyTicketDue(tx, accountId, {
          ticketId: ticket.id,
          userIds: recipients.filter((r) => r.id === ticket.id).map((r) => r.user_id),
          kind: ticket.kind,
          updatedAt: ticket.updated_at,
        });
    }
    return { overdue: overdue.length, dueSoon: dueSoon.length };
  }, getWorkerPrisma());
}
