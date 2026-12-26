/**
 * Meta's answers about a maximum price (backlog 95). A business can set one on a marketing template in Meta's own tool;
 * such a template goes out only on Meta's marketing route (lib/whatsapp/marketing-route).
 *
 * CAMPAIGN_PRICE_REFUSALS_ENABLED (worker): exactly "true". Off: every answer below fails one person, as before, and
 * "Retry failed" tries them again. Rows and pauses written while it was on stay as they are.
 *
 *   131061  the template reached the normal route. Nobody on that route can get it, so the campaign pauses and the person
 *           stays unsent. Only when phone numbers of this campaign take the marketing route now is it about one person:
 *           one without a phone number (always the normal route) fails for good and the rest go on. A phone number can still
 *           get it there, because Meta itself falls back to the normal route for an account it does not count as onboarded:
 *           the first one fails (kept for "Retry failed"), a second one in a row pauses the campaign.
 *   131062, 131065, 131066  about this person (no phone number, country, price or quality): failed for good.
 *
 * Only a definite refusal gets here: an unclear send (a 5xx or a timeout, whatever code it carries) goes to "Needs review".
 * Codes checked in Meta's documentation on 26 December 2026. It shows 131062 and 131066 as answers to the request, and does
 * not say it for 131061 and 131065, nor whether any also comes later as a status, so both ways are handled (broadcast-core, ingest).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { shouldUseMarketingRoute, marketingApiEnabled } from '@/lib/whatsapp/marketing-route';
import { MAX_PRICE_ROUTE_CODE, PRICE_NO_PHONE_CODE, PRICE_ROUTE_CODE, priceRefusalMessage } from '@/lib/whatsapp/send-refusal-codes';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';

export function campaignPriceRefusalsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_PRICE_REFUSALS_ENABLED === 'true';
}

export interface PriceRefusal {
  /** Everyone else would be refused too: the campaign pauses. */
  pause: boolean;
  /** What a failed person is stored with: Meta's code as a negative number (send-refusal-codes), and its reason. */
  code: number;
  message: string;
}

/** What a price answer means for a campaign, or null for any other code. */
export function priceRefusal(code: number | null | undefined, ctx: {
  /** Sent to a business-scoped user ID. */
  noPhone: boolean;
  /** Phone numbers of this campaign take the marketing route now; false when that is not known. */
  routeOpen: boolean;
  /** Another phone number was refused the same way and nobody was reached since. */
  refusedBefore: boolean;
}): PriceRefusal | null {
  const as = (stored: number, pause = false) => ({ pause, code: stored, message: priceRefusalMessage(stored)! });
  if (code === MAX_PRICE_ROUTE_CODE) {
    if (!ctx.routeOpen) return as(PRICE_ROUTE_CODE, true);
    return ctx.noPhone ? as(PRICE_NO_PHONE_CODE) : as(PRICE_ROUTE_CODE, ctx.refusedBefore);
  }
  return code && priceRefusalMessage(-code) ? as(-code) : null;
}

/** The same for an answer that came later as a failed status. Null for another code, a normal chat message or the switch off. */
export async function latePriceRefusal(tx: TenantTransaction, accountId: string, messageId: string, code: number | undefined): Promise<PriceRefusal | null> {
  if (!campaignPriceRefusalsEnabled() || !code || !priceRefusalMessage(-code)) return null;
  const [row] = await tx.$queryRaw<{
    phone: string | null; wa_user_id: string | null; template_name: string; template_language: string | null;
    enabled: boolean | null; sharing: boolean | null; status: string | null; refused_at: Date | null; refused_before: boolean;
  }[]>`
    SELECT c.phone, c.wa_user_id, COALESCE(v.template_name,b.template_name) AS template_name,
      CASE WHEN v.id IS NULL THEN b.template_language ELSE v.template_language END AS template_language,
      w.marketing_api_enabled AS enabled, w.marketing_activity_sharing AS sharing, w.marketing_api_status AS status, w.marketing_api_refused_at AS refused_at,
      -- Same version, and nobody sent to after that one was reached: then the route works for the others.
      EXISTS(SELECT 1 FROM broadcast_recipients o WHERE o.account_id=r.account_id AND o.broadcast_id=r.broadcast_id AND o.id<>r.id
        AND o.variant_id IS NOT DISTINCT FROM r.variant_id AND o.status='failed' AND o.error_code=${PRICE_ROUTE_CODE}::int AND o.sent_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM broadcast_recipients d WHERE d.account_id=o.account_id AND d.broadcast_id=o.broadcast_id
          AND d.variant_id IS NOT DISTINCT FROM o.variant_id AND d.status IN ('delivered','read','replied') AND d.sent_at > o.sent_at)) AS refused_before
    FROM broadcast_recipients r
    JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    LEFT JOIN broadcast_variants v ON v.account_id=r.account_id AND v.id=r.variant_id
    LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
    LEFT JOIN whatsapp_config w ON w.account_id=b.account_id AND (w.id=b.whatsapp_config_id OR (b.whatsapp_config_id IS NULL AND w.is_default))
    WHERE r.account_id=${accountId}::uuid AND r.whatsapp_message_id=${messageId} LIMIT 1`;
  if (!row) return null;
  const templates = await tx.$queryRaw<{ language: string | null; category: string }[]>`
    SELECT language, category FROM message_templates WHERE account_id=${accountId}::uuid AND name=${row.template_name}`;
  return priceRefusal(code, {
    noPhone: resolveContactSendTarget(row)?.isPhone === false,
    routeOpen: shouldUseMarketingRoute({
      switchOn: marketingApiEnabled(), category: pickTemplateRow(templates, row.template_language)?.category, recipient: '', now: new Date(),
      number: row.enabled === null ? null : { enabled: row.enabled, activitySharing: row.sharing === true, status: row.status, refusedAt: row.refused_at },
    }),
    refusedBefore: row.refused_before,
  });
}
