/**
 * Marketing consent of a past buyer, for the win-back message and the reorder reminder of store orders (v1.4-j). These go to
 * people who may never have ordered in the Bodhinox shop, so three explicit yeses are accepted, any one of them:
 *   1. a WhatsApp opt-in on the contact (contacts.opted_in_at);
 *   2. the contact's newest order that recorded an answer (orders.marketing_opt_in) said yes;
 *   3. the newest Shopify or WooCommerce event that carried an answer (commerce_events.marketing_consent) said yes: the store's
 *      own marketing consent, already used for store-event messages.
 * A block or an opt-out at any time beats all three, and unknown never sends.
 */
import { createAdminClient } from '@/lib/data/admin';
import type { TenantTransaction } from '@/lib/db/tenant';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { marketingConsentRefusal, type MarketingConsentContact } from './marketing-consent';

/** Why this contact may not get marketing (contact_blocked, opted_out, no_marketing_consent), or null. */
export async function contactMarketingRefusalTx(tx: TenantTransaction, accountId: string,
  contact: MarketingConsentContact & { id: string }): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ allowed: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contact.id}::uuid AND c.opted_in_at IS NOT NULL)
      OR COALESCE((SELECT o.marketing_opt_in FROM orders o WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contact.id}::uuid
        AND o.marketing_opt_in IS NOT NULL ORDER BY o.created_at DESC, o.id DESC LIMIT 1), false)
      OR COALESCE((SELECT e.marketing_consent FROM commerce_events e WHERE e.account_id=${accountId}::uuid AND e.contact_id=${contact.id}::uuid
        AND e.source IN ('shopify','woocommerce') AND e.marketing_consent IS NOT NULL ORDER BY e.created_at DESC, e.id DESC LIMIT 1), false) AS allowed`;
  return marketingConsentRefusal({ marketing_opt_in: row.allowed ? true : null }, contact);
}

/**
 * The chat for a buyer who has none on WhatsApp yet (usual for a store order): found or created on the number `configId`. Null
 * when there is no usable phone, or the phone now belongs to another contact. A database error is thrown, so the job retries.
 */
export async function resolveBuyerConversation(accountId: string,
  buyer: { contactId: string; phone: string | null; configId: string }): Promise<string | null> {
  const digits = normalizePhone(buyer.phone ?? '');
  if (!digits) return null;
  try {
    const { conversationId, contactId } = await resolveConversationByPhone(createAdminClient({ accountId, role: 'owner' }), accountId,
      `+${digits}`, null, { whatsappConfigId: buyer.configId });
    return contactId === buyer.contactId ? conversationId : null;
  } catch (error) {
    if (error instanceof SendMessageError && error.code !== 'db_error') return null;
    throw error;
  }
}
