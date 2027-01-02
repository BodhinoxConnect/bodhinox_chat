/**
 * Backlog 179: the ticket a flow opens (the "Create ticket" action, nodes/actions.ts), on the worker and in the caller's
 * transaction, together with the run's progress. One ticket for each sent WhatsApp form and contact, whatever flows, steps or
 * repeats ask for it; two forms sent separately give two. Without a form: one for each run and action.
 *
 * The form is the last one this customer submitted that this run sent, or that started this run (event_response_id); never the
 * calendar of a Date question: a run that only a calendar started ("any form") opens no ticket. A run that starts another flow passes its form on (handedOverForm). The ticket keeps only links: the answers stay in the form's chat message (core.ts getTicket). Nobody is its creator. Nothing is logged.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createTicket } from './core';
import { flowTicketStepEnabled } from './flag';
import type { FlowTicketAction } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run's form (see above) as a query of at most one row: id, session_id. A form made by the app (system_kind) is none. */
function formOfRun(accountId: string, run: { id: string; contact_id: string; response_id: unknown }): Prisma.Sql {
  const response = typeof run.response_id === 'string' && UUID.test(run.response_id) ? run.response_id : null;
  return Prisma.sql`SELECT r.id, r.session_id FROM whatsapp_form_responses r
    WHERE r.account_id=${accountId}::uuid AND r.contact_id=${run.contact_id}::uuid AND (r.id=${response}::uuid OR EXISTS (
      SELECT 1 FROM whatsapp_form_sessions s WHERE s.account_id=r.account_id AND s.id=r.session_id AND s.flow_run_id=${run.id}::uuid))
      AND NOT EXISTS (SELECT 1 FROM whatsapp_forms f WHERE f.account_id=r.account_id AND f.id=r.form_id AND f.system_kind IS NOT NULL)
    ORDER BY r.created_at DESC, r.id DESC LIMIT 1`;
}

/**
 * The variable that gives the run's form to a flow this run starts. Without a form: the submission that started this run (a calendar),
 * so the next flow knows it too and opens no ticket. Empty without either, and while the switch is off.
 */
export async function handedOverForm(run: { id: string; account_id: string; contact_id: string; vars: Readonly<Record<string, unknown>> }): Promise<{ event_response_id?: string }> {
  if (!flowTicketStepEnabled()) return {};
  const started = run.vars.event_response_id;
  const [form] = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT form.id::text AS id FROM (${formOfRun(run.account_id, { ...run, response_id: started })}) form`, getWorkerPrisma());
  if (form) return { event_response_id: form.id };
  return typeof started === 'string' && UUID.test(started) ? { event_response_id: started } : {};
}

/** `run` is the locked row of the run; `place` names the action in it. */
export async function openFlowTicketTx(tx: TenantTransaction, accountId: string, action: FlowTicketAction,
  run: { id: string; contact_id: string | null; conversation_id: string | null; response_id: string | null }, place: string): Promise<'opened' | 'exists' | 'no_chat' | 'calendar'> {
  // `sent`: the form as it was sent (its session), so a second submission of it counts as the same. The first submission is linked.
  const [form] = run.contact_id ? await tx.$queryRaw<{ sent: string; message_id: string | null }[]>`
    WITH form AS (${formOfRun(accountId, { ...run, contact_id: run.contact_id })})
    SELECT COALESCE(form.session_id, form.id)::text AS sent, (
      SELECT m.id::text FROM whatsapp_form_responses r
        JOIN messages m ON m.account_id=r.account_id AND m.conversation_id=r.conversation_id AND m.message_id=r.message_id
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${run.contact_id}::uuid AND (r.id=form.id OR r.session_id=form.session_id)
      ORDER BY r.created_at, r.id LIMIT 1) AS message_id
    FROM form` : [];
  // Started by the answer of the app's own calendar, and no form since: there is nothing to open a ticket for.
  if (!form && run.contact_id && run.response_id && UUID.test(run.response_id)) {
    const calendar = await tx.$queryRaw<unknown[]>`SELECT 1 FROM whatsapp_form_responses r JOIN whatsapp_forms f ON f.account_id=r.account_id AND f.id=r.form_id
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${run.contact_id}::uuid AND r.id=${run.response_id}::uuid AND f.system_kind IS NOT NULL`;
    if (calendar.length) return 'calendar';
  }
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
