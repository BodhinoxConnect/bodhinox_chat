/**
 * "Asked about this product" (v3.0-h). Off unless PRODUCT_INQUIRY_ENABLED is exactly "true" (web and worker).
 *
 * Worker: a WhatsApp message sent with "Message business" on a catalogue product stores Meta's product_retailer_id in
 * messages.referred_product_retailer_id. Web: GET /api/inbox/messages/[messageId]/product finds the product for the
 * card above the message. Unset, nothing is stored and the route answers 404; turned off later, stored ids stay and
 * the cards disappear. Nothing here logs the id, the product or the message. Server only.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { minorFromDb } from './money';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ID = 200;

export function productInquiryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRODUCT_INQUIRY_ENABLED === 'true';
}

/** The product id in an inbound message's untrusted `context`, trimmed and bounded, or null. Never throws. */
export function parseReferredProduct(context: unknown): string | null {
  if (!context || typeof context !== 'object') return null;
  const product = (context as Record<string, unknown>).referred_product;
  if (!product || typeof product !== 'object') return null;
  const raw = (product as Record<string, unknown>).product_retailer_id;
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return id.length >= 1 && id.length <= MAX_ID && !/[\u0000-\u001f\u007f]/.test(id) ? id : null;
}

export interface InquiryProduct {
  id: string;
  name: string;
  price_minor: number | null;
  currency: string | null;
  image_url: string | null;
}

/**
 * The product a customer message asked about, looked up in the caller's workspace only. 'not_found' when the message is
 * not a product question the caller can see; `product: null` when no catalogue of this workspace has the id. When two
 * catalogues share the id, the one linked to the chat's number wins. Hidden products count: the customer asked about it.
 */
export async function inquiryProductFor(ctx: TenantContext, messageId: string): Promise<'not_found' | { product: InquiryProduct | null }> {
  if (!UUID.test(messageId)) return 'not_found';
  return withTenant(ctx, async (tx) => {
    const notHidden = visibilityRestricted(ctx.role) ? Prisma.sql`AND m.hidden_at IS NULL` : Prisma.empty;
    const messages = await tx.$queryRaw<{ retailer_id: string; whatsapp_config_id: string | null }[]>`
      SELECT m.referred_product_retailer_id AS retailer_id, c.whatsapp_config_id::text AS whatsapp_config_id
      FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      WHERE m.account_id=${ctx.accountId}::uuid AND m.id=${messageId}::uuid AND m.sender_type='customer'
        AND m.referred_product_retailer_id IS NOT NULL
        AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL ${notHidden}
        AND ${conversationVisible('c')}`;
    const message = messages[0];
    if (!message) return 'not_found';
    const rows = await tx.$queryRaw<(Omit<InquiryProduct, 'price_minor'> & { price_minor: bigint | null })[]>`
      SELECT p.id::text AS id, p.name, p.price_minor, p.currency, p.image_url
      FROM products p
      JOIN whatsapp_catalogs wc ON wc.account_id=p.account_id AND wc.id=p.catalog_row_id
      WHERE p.account_id=${ctx.accountId}::uuid AND p.retailer_id=${message.retailer_id}
      ORDER BY (wc.whatsapp_config_id IS NOT DISTINCT FROM ${message.whatsapp_config_id}::uuid) DESC, p.synced_at DESC, p.id
      LIMIT 1`;
    const row = rows[0];
    return { product: row ? { ...row, price_minor: minorFromDb(row.price_minor) } : null };
  });
}
