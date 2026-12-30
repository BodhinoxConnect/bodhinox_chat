import { newestMarketingAnswerTx } from '@/lib/commerce/contact-marketing-consent';
import { isStoreOrderSource } from '@/lib/commerce/store-order';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Vars = Readonly<Record<string, unknown>> | null | undefined;

/** The connected store's order that started a run, from its event variables, or null. */
function storeOrderOf(vars: Vars): { source: string; orderId: string } | null {
  const source = vars?.event_source, orderId = vars?.event_order_id;
  return typeof source === 'string' && isStoreOrderSource(source) && typeof orderId === 'string' && UUID.test(orderId) ? { source, orderId } : null;
}

/** What a flow started by another run must know, so its marketing templates are checked too (empty for any other run). */
export function storeOrderVars(vars: Vars): Record<string, unknown> {
  const order = storeOrderOf(vars);
  return order ? { event_source: order.source, event_order_id: order.orderId } : {};
}

/**
 * True when a flow or rule started by a connected store's order must not send this MARKETING template: the buyer's newest answer is
 * a no, or there is none and this very order created the contact. The rule of the Shopify messages in Settings (event-rules.ts).
 * A template not synced in the asked language counts as marketing when any of its languages is.
 */
export async function storeOrderMarketingRefused(
  accountId: string, contactId: string | null, vars: Vars, template: { template_name: string; language?: string | null },
): Promise<boolean> {
  const order = storeOrderOf(vars);
  if (!contactId || !order) return false;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{ category: string | null; language: string | null }[]>`
      SELECT category,language FROM message_templates WHERE account_id=${accountId}::uuid AND name=${template.template_name}`;
    const exact = rows.filter((r) => template.language && r.language?.toLowerCase() === template.language.toLowerCase());
    if (!(exact.length ? exact : rows).some((r) => r.category?.toUpperCase() === 'MARKETING')) return false;
    const answer = await newestMarketingAnswerTx(tx, accountId, contactId);
    if (answer !== null) return !answer;
    // A WooCommerce order's id carries its store in front (external-orders.ts); the event has the store's own id.
    const [made] = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (SELECT 1 FROM commerce_events e
      JOIN orders o ON o.account_id=e.account_id AND o.source=e.source AND e.external_id=regexp_replace(o.external_id, '^.*:', '')
      WHERE e.account_id=${accountId}::uuid AND e.created_contact_id=${contactId}::uuid AND o.id=${order.orderId}::uuid) AS found`;
    return made?.found === true;
  }, getWorkerPrisma());
}
