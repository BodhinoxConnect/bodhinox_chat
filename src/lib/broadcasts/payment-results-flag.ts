/**
 * Switch for the payment groups of a campaign (backlog 347): Paid, Payment pending, Payment failed and Did not buy on the
 * campaign page, each with a list and "Create segment". Off unless exactly "true".
 *
 * CAMPAIGN_PAYMENT_RESULTS_ENABLED is read on the web service and on the worker (flow segment conditions compile filters
 * there): turn the worker on first. There is no build variable: the page learns it from
 * GET /api/broadcasts/[id]/payment-groups, which answers 404 while it is off.
 * Off: a segment with one of the groups still loads, but is refused when used and matches nobody. A campaign already
 * created from an unpaid group keeps leaving out people who paid or ordered (lib/broadcasts/payment-groups).
 */
export function campaignPaymentResultsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_PAYMENT_RESULTS_ENABLED === 'true';
}
