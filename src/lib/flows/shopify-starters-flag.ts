/**
 * Backlog 329 a: the ready-made Shopify order flows and the "customer gets both" warnings, only while
 * SHOPIFY_STARTER_FLOWS_ENABLED is exactly "true" and store orders are on (without them a Shopify order starts nothing).
 * Web only: a flow made from a starter is an ordinary flow and keeps running when this is off. NEXT_PUBLIC_ is read by its
 * full name, as in commerce/store-order.ts: the build puts its value in.
 */
export function shopifyStarterFlowsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SHOPIFY_STARTER_FLOWS_ENABLED?.trim() === 'true' && env.EXTERNAL_ORDERS_ENABLED === 'true'
    && process.env.NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED === 'true';
}
