import { Prisma } from '@prisma/client';
import { shopifyCartLinkEnabled } from './shopify-cart-flag';

/**
 * SQL for "this WhatsApp cart is paid in the Shopify store, not here" (backlog 340), so no payment link or pay-in-chat request is made for
 * it: the customer could pay twice. The query calls orders `o`. Two cases:
 *   - it was given a Shopify link (cart_checkout), also after the switch is turned off: that link stays open in the store;
 *   - it will be given one: the workspace finishes carts in Shopify and the job that sends the link has not decided about this one yet.
 * The caller that makes the payment reads it under the order's row lock. The other way round is cartTargetTx (shopify-cart-link.ts).
 */
export const cartGoesToStoreSql = (): Prisma.Sql => shopifyCartLinkEnabled()
  ? Prisma.sql`(o.cart_checkout IS NOT DISTINCT FROM 'shopify' OR (o.cart_checkout IS NULL AND o.source='whatsapp' AND o.priced_at IS NULL
      AND EXISTS (SELECT 1 FROM commerce_settings cs WHERE cs.account_id=o.account_id AND cs.whatsapp_cart_checkout='shopify')
      AND NOT EXISTS (SELECT 1 FROM order_messages om WHERE om.account_id=o.account_id AND om.order_id=o.id AND om.kind='checkout_link')))`
  : Prisma.sql`(o.cart_checkout IS NOT DISTINCT FROM 'shopify')`;
