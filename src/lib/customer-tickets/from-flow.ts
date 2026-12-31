/**
 * Backlog 179: the ticket a flow opens (the "Create ticket" action, nodes/actions.ts), on the worker and in the caller's
 * transaction, together with the run's progress. One ticket for each sent WhatsApp form and contact, whatever flows, steps or
 * repeats ask for it; two forms sent separately give two. Without a form: one for each run and action.
 *
 * The form is the last one this customer submitted that this run sent, or that started this run (event_response_id). The ticket
 * keeps only links: the answers stay in the form's chat message (core.ts getTicket). Nobody is its creator. Nothing is logged.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { createTicket } from './core';
import type { FlowTicketAction } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `run` is the locked row of the run; `place` names the action in it. */
export async function openFlowTicketTx(tx: TenantTransaction, accountId: string, action: FlowTicketAction,
  run: { id: string; contact_id: string | null; conversation_id: string | null; response_id: string | null }, place: string): Promise<'opened' | 'exists' | 'no_chat'> {
  const response = run.response_id && UUID.test(run.response_id) ? run.response_id : null;
  // `sent`: the form as it was sent (its session), so a second submission of it counts as the same. The first submission is linked.
  const [form] = run.contact_id ? await tx.$queryRaw<{ sent: string; message_id: string | null }[]>`
    WITH form AS (
      SELECT r.id, r.session_id FROM whatsapp_form_responses r
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${run.contact_id}::uuid AND (r.id=${response}::uuid OR EXISTS (
        SELECT 1 FROM whatsapp_form_sessions s WHERE s.account_id=r.account_id AND s.id=r.session_id AND s.flow_run_id=${run.id}::uuid))
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
    SELECT COALESCE(form.session_id, form.id)::text AS sent, (
      SELECT m.id::text FROM whatsapp_form_responses r
        JOIN messages m ON m.account_id=r.account_id AND m.conversation_id=r.conversation_id AND m.message_id=r.message_id
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${run.contact_id}::uuid AND (r.id=form.id OR r.session_id=form.session_id)
      ORDER BY r.created_at, r.id LIMIT 1) AS message_id
    FROM form` : [];
  const key = form ? `form:${form.sent}:${run.contact_id}` : `run:${run.id}:${place}`;
  // Two workers, or two flows on one form, wait for each other here; the unique index is the last guard.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`flow-ticket:${accountId}:${key}`}, 0))`;
  const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM tickets WHERE account_id=${accountId}::uuid AND source_key=${key}`;
  if (existing) return 'exists';
  if (!form?.message_id && !run.conversation_id) return 'no_chat';
  // A team deleted since: the ticket opens without one instead of being lost.
  const [team] = action.team_id ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM teams WHERE account_id=${accountId}::uuid AND id=${action.team_id}::uuid` : [];
  await createTicket(tx, accountId, null, { subject: action.subject, priority: action.priority, team_id: team?.id ?? null,
    ...(form?.message_id ? { message_id: form.message_id } : { conversation_id: run.conversation_id }) }, key);
  return 'opened';
}
