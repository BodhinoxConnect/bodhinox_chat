/**
 * v2.2-d customer tickets: /api/tickets, the Tickets section of the contact panel and "Create ticket" on a message; v2.2-e
 * adds the Tickets page, alerts, webhooks, the report and the solved message. On only when CUSTOMER_TICKETS_ENABLED is
 * exactly "true" (web and worker, read at run time). Server only: the browser learns it from
 * the workspace channels state. Not to be confused with Bodhinox's own help desk (src/lib/support).
 */
export function customerTicketsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CUSTOMER_TICKETS_ENABLED === 'true';
}
