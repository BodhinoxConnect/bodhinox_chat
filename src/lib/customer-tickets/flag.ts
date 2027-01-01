/**
 * v2.2-d customer tickets: /api/tickets, the Tickets section of the contact panel and "Create ticket" on a message; v2.2-e
 * adds the Tickets page, alerts, webhooks, the report and the solved message. On only when CUSTOMER_TICKETS_ENABLED is
 * exactly "true" (web and worker, read at run time). Server only: the browser learns it from
 * the workspace channels state. Not to be confused with Bodhinox's own help desk (src/lib/support).
 */
export function customerTicketsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CUSTOMER_TICKETS_ENABLED === 'true';
}

/**
 * Backlog 179: the flow action "Create ticket" (from-flow.ts). Only when FLOW_TICKET_STEP_ENABLED is exactly "true" and customer
 * tickets are on, on web and worker. Off: the builder does not offer it, a flow with it cannot be published and a live one skips it.
 */
export function flowTicketStepEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_TICKET_STEP_ENABLED === 'true' && customerTicketsEnabled(env);
}
