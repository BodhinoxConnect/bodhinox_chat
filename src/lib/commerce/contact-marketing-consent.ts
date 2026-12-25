/**
 * Marketing consent of a past buyer, for the win-back message and the reorder reminder of store orders (v1.4-j). These go to
 * people who may never have ordered in the Bodhinox shop, so an answer counts from any of three places:
 *   1. a WhatsApp opt-in on the contact (contacts.opted_in_at), always a yes;
 *   2. the contact's newest order that recorded an answer (orders.marketing_opt_in);
 *   3. the newest answer on a Shopify or WooCommerce order, checkout or cart (commerce_events.marketing_consent): the store's own
 *      marketing consent, already used for store-event messages.
 * The newest of these answers decides, so a later no from one place ends an older yes from another; at the same moment the no
 * counts. A block or an opt-out at any time beats a yes, and unknown never sends.
 *
 * A store repeats an order's answer on every later event of that order, so an event's arrival says nothing about a yes. A store
 * answer counts from payload.consent_at (the store's own date of the answer), else payload.order_created_at. Where that leaves
 * doubt, the stricter reading: a yes with no date is older than any no, a later yes on the same order does not make it newer, and
 * a no with no date, or one that follows a yes on the same order, counts from the arrival of the first event that brought it.
 */
import { createAdminClient } from '@/lib/data/admin';
import type { TenantTransaction } from '@/lib/db/tenant';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { marketingConsentRefusal, type MarketingConsentContact } from './marketing-consent';

/** Store answers read per contact, newest first; a buyer has a handful. */
const MAX_STORE_EVENTS = 500;

/** The contact's newest marketing answer from any of the three places: true, false, or null when there is none. `storeYes` as below. */
export async function newestMarketingAnswerTx(tx: TenantTransaction, accountId: string, contactId: string,
  { storeYes = true } = {}): Promise<boolean | null> {
  // false sorts before true: the stricter answer wins a tie.
  const [newest] = await tx.$queryRaw<{ yes: boolean }[]>`
    WITH events AS (
      SELECT e.marketing_consent AS yes, e.created_at AS arrived, (e.payload->>'consent_at')::timestamptz AS own_at,
        (e.payload->>'order_created_at')::timestamptz AS order_at,
        -- Two stores of one workspace can use the same order number.
        jsonb_build_array(e.source, COALESCE(e.external_id, e.id::text), e.payload->>'shop_domain', e.payload->>'store_url') AS ord
      FROM commerce_events e WHERE e.account_id=${accountId}::uuid AND e.contact_id=${contactId}::uuid
        AND e.source IN ('shopify','woocommerce') AND e.marketing_consent IS NOT NULL ORDER BY e.created_at DESC LIMIT ${MAX_STORE_EVENTS}
    ), runs AS (
      SELECT *, bool_or(yes) OVER (PARTITION BY ord) AS changed, max(arrived) FILTER (WHERE yes) OVER (PARTITION BY ord ORDER BY arrived) AS after_yes
      FROM events
    ), store AS (
      SELECT yes, CASE
          WHEN yes THEN min(COALESCE(own_at, order_at, '-infinity')) OVER (PARTITION BY ord)
          WHEN own_at IS NOT NULL THEN own_at
          WHEN order_at IS NOT NULL AND NOT changed THEN order_at
          ELSE min(arrived) OVER (PARTITION BY ord, yes, after_yes) END AS at
      FROM runs
    )
    SELECT a.yes FROM (
      (SELECT true AS yes, c.opted_in_at AS at FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid AND c.opted_in_at IS NOT NULL)
      UNION ALL
      (SELECT o.marketing_opt_in, COALESCE(o.marketing_opt_in_at, o.created_at) FROM orders o WHERE o.account_id=${accountId}::uuid
        AND o.contact_id=${contactId}::uuid AND o.marketing_opt_in IS NOT NULL ORDER BY 2 DESC, 1 LIMIT 1)
      UNION ALL
      (SELECT s.yes, s.at FROM store s WHERE ${storeYes}::boolean OR NOT s.yes)
    ) a ORDER BY a.at DESC, a.yes LIMIT 1`;
  return newest?.yes ?? null;
}

/**
 * Why this contact may not get marketing (contact_blocked, opted_out, no_marketing_consent), or null. `storeYes` false: a yes given
 * to Shopify or WooCommerce is not enough for this message, but a no given there still ends an older yes.
 */
export async function contactMarketingRefusalTx(tx: TenantTransaction, accountId: string,
  contact: MarketingConsentContact & { id: string }, options: { storeYes?: boolean } = {}): Promise<string | null> {
  const newest = await newestMarketingAnswerTx(tx, accountId, contact.id, options);
  return marketingConsentRefusal({ marketing_opt_in: newest ? true : null }, contact);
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
