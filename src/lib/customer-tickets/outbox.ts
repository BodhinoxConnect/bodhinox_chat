/**
 * What a ticket change leaves for the worker (v2.2-e), written in the SAME transaction as the change, so a change is never
 * without its job nor a job without its change. Payloads hold ids only.
 */
import type { TenantTransaction } from '@/lib/db/tenant';

/** Outbound webhooks for a new ticket or a status change (webhook-events.ts). */
export const TICKET_EVENT_JOB = 'tickets.event';
/** The "your ticket is solved" WhatsApp message (solved-message.ts). */
export const TICKET_SOLVED_JOB = 'tickets.solved_message';

async function insertJob(tx: TenantTransaction, accountId: string, type: string, payload: object, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    VALUES(${type},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey}) ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** One job per 'created' or 'status' history row; the worker decides whether any endpoint listens. */
export async function queueTicketEvent(tx: TenantTransaction, accountId: string, ticketId: string, eventId: string,
  kind: 'created' | 'status_changed'): Promise<void> {
  await insertJob(tx, accountId, TICKET_EVENT_JOB, { ticketId, eventId, kind }, `ticket-event:${eventId}`);
}

/**
 * Ask the worker to tell the customer their ticket is solved. Nothing is queued unless the workspace turned the message on
 * and the ticket has a chat. One notice per history row, so one per ticket and status change. Returns the notice id.
 */
export async function requestSolvedNotice(tx: TenantTransaction, accountId: string,
  input: { ticketId: string; eventId: string; conversationId: string | null; userId: string }): Promise<string | null> {
  if (!input.conversationId) return null;
  const [settings] = await tx.$queryRaw<{ on: boolean }[]>`SELECT solved_message_enabled AND solved_message_text IS NOT NULL AS on
    FROM ticket_settings WHERE account_id=${accountId}::uuid`;
  if (!settings?.on) return null;
  const [notice] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO ticket_customer_notices(ticket_id,event_id,conversation_id,requested_by)
    VALUES(${input.ticketId}::uuid,${input.eventId}::uuid,${input.conversationId}::uuid,${input.userId}::uuid)
    ON CONFLICT (account_id, event_id) DO NOTHING RETURNING id::text AS id`;
  if (!notice) return null;
  await insertJob(tx, accountId, TICKET_SOLVED_JOB, { noticeId: notice.id }, `ticket-solved:${input.eventId}`);
  return notice.id;
}
