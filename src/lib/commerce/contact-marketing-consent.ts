/**
 * Marketing consent of a past buyer, for the win-back message and the reorder reminder of store orders (v1.4-j). These go to
 * people who may never have ordered in the Bodhinox shop, so an answer counts from any of three places:
 *   1. a WhatsApp opt-in on the contact (contacts.opted_in_at), always a yes;
 *   2. the contact's newest order that recorded an answer (orders.marketing_opt_in);
 *   3. the newest Shopify or WooCommerce event that carried an answer (commerce_events.marketing_consent): the store's own
 *      marketing consent, already used for store-event messages.
 * The newest of these answers decides, so a later no from one place ends an older yes from another; at the same moment the no
 * counts. A block or an opt-out at any time beats a yes, and unknown never sends.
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
  // false sorts before true: the stricter answer wins a tie.
  const [newest] = await tx.$queryRaw<{ yes: boolean }[]>`
    SELECT a.yes FROM (
      (SELECT true AS yes, c.opted_in_at AS at FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contact.id}::uuid AND c.opted_in_at IS NOT NULL)
      UNION ALL
      (SELECT o.marketing_opt_in, COALESCE(o.marketing_opt_in_at, o.created_at) FROM orders o WHERE o.account_id=${accountId}::uuid
        AND o.contact_id=${contact.id}::uuid AND o.marketing_opt_in IS NOT NULL ORDER BY 2 DESC, 1 LIMIT 1)
      UNION ALL
      (SELECT e.marketing_consent, e.created_at FROM commerce_events e WHERE e.account_id=${accountId}::uuid AND e.contact_id=${contact.id}::uuid
        AND e.source IN ('shopify','woocommerce') AND e.marketing_consent IS NOT NULL ORDER BY 2 DESC, 1 LIMIT 1)
    ) a ORDER BY a.at DESC, a.yes LIMIT 1`;
  return marketingConsentRefusal({ marketing_opt_in: newest?.yes ? true : null }, contact);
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
