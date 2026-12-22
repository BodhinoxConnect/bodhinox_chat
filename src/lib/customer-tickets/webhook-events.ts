/**
 * Outbound webhooks for customer tickets (v2.2-e): ticket.created and ticket.status_changed, from the tickets.event job that
 * a change queues in its own transaction (outbox.ts). Ids, words and times only: never the subject, the description or a
 * field value. status and previous_status describe the change itself, even when it is delivered after a later one; every
 * other value is the ticket's current one.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { customerTicketsEnabled } from './flag';
import type { TicketRow } from './types';

export type TicketWebhookRow = Pick<TicketRow, 'id' | 'number' | 'status' | 'priority' | 'contact_id' | 'conversation_id' | 'assigned_to'
  | 'team_id' | 'due_at' | 'created_at' | 'solved_at'>;

/** The webhook data for a ticket (pure; a fixed allow-list of fields). */
export function ticketWebhookData(ticket: TicketWebhookRow, change: { previousStatus?: string | null } = {}): Record<string, unknown> {
  return {
    ticket_id: ticket.id,
    number: ticket.number,
    status: ticket.status,
    ...(change.previousStatus ? { previous_status: change.previousStatus } : {}),
    priority: ticket.priority,
    contact_id: ticket.contact_id,
    conversation_id: ticket.conversation_id,
    assigned_to_user_id: ticket.assigned_to,
    team_id: ticket.team_id,
    due_at: ticket.due_at?.toISOString() ?? null,
    created_at: ticket.created_at.toISOString(),
    solved_at: ticket.solved_at?.toISOString() ?? null,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_OF = {
  created: { webhook: 'ticket.created', history: 'created' },
  status_changed: { webhook: 'ticket.status_changed', history: 'status' },
} as const;

/** The 'tickets.event' job: one signed delivery per subscribed endpoint, queued once (dispatchOnce). */
export async function handleTicketEventJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  // Switched off after endpoints subscribed (a rollback): nothing is read or sent.
  if (!customerTicketsEnabled()) return;
  const { ticketId, eventId, kind } = payload;
  if (typeof ticketId !== 'string' || !UUID.test(ticketId) || typeof eventId !== 'string' || !UUID.test(eventId)
    || (kind !== 'created' && kind !== 'status_changed')) throw new Error('Invalid ticket event payload');
  const { webhook, history } = EVENT_OF[kind];
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<(TicketWebhookRow & { from_value: string | null; to_value: string | null })[]>`
    SELECT t.id::text AS id, t.number, t.status, t.priority, t.contact_id::text AS contact_id, t.conversation_id::text AS conversation_id,
      t.assigned_to::text AS assigned_to, t.team_id::text AS team_id, t.due_at, t.created_at, t.solved_at, e.from_value, e.to_value
    FROM ticket_events e JOIN tickets t ON t.account_id=e.account_id AND t.id=e.ticket_id
    WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid AND e.ticket_id=${ticketId}::uuid AND e.kind=${history}`, getWorkerPrisma());
  // Deleted (a customer erased) before dispatch: there is nothing left to describe.
  if (!row) return;
  const { from_value, to_value, ...ticket } = row;
  // A new ticket is always open.
  const status = (kind === 'created' ? 'open' : to_value ?? ticket.status) as TicketRow['status'];
  const data = ticketWebhookData({ ...ticket, status }, { previousStatus: kind === 'status_changed' ? from_value : null });
  const [{ dispatchOnce }, { createAdminClient }, { dispatchWebhookEvent }] = await Promise.all([
    import('@/lib/jobs/dispatch'), import('@/lib/data/admin'), import('@/lib/webhooks/deliver'),
  ]);
  await dispatchOnce(accountId, `ticket-event:${eventId}:webhook`, async () => {
    await dispatchWebhookEvent(createAdminClient({ accountId, role: 'owner' }), accountId, webhook, data);
    return { queued: true };
  });
}
