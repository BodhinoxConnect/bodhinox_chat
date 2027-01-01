/**
 * Meta send refusals with a meaning of their own (lib/whatsapp/send-refusals explains each). No imports,
 * so the campaign page can use the codes too.
 */
export type CampaignHaltReason = 'spam_limit' | 'payment_issue' | 'template_unavailable' | 'products_unavailable' | 'max_price' | 'offer_ended' | 'plan_limit' | 'not_sending' | 'held_dropped';

export const SPAM_LIMIT_CODE = 131048;
export const PAYMENT_ISSUE_CODE = 131042;
export const MARKETING_LIMIT_CODE = 131049;
export const CANNOT_RECEIVE_CODE = 131026;
/**
 * Meta's documented throughput limits (application, account, Cloud API and per-recipient pair rate),
 * refused synchronously before anything is delivered. The only codes retried automatically: campaigns
 * by their pass-level backoff (broadcast-core THROTTLE_CODES), flow sends and scheduled replies by the
 * bounded in-process retry (lib/whatsapp/send-retry-policy, only on a 4xx response).
 */
export const TRANSIENT_REFUSAL_CODES: ReadonlySet<number> = new Set([4, 80007, 130429, 131056]);
/** Meta's "template is paused" and "template is disabled" send errors. */
export const TEMPLATE_UNAVAILABLE_CODES: ReadonlySet<number> = new Set([132015, 132016]);
/**
 * Bodhinox's own skips (v3.1-a), never sent to Meta: negative, because Meta's codes are positive. A value was missing with
 * no fallback text; the person's own picture or file link cannot be used. Backlog 347: a person who paid, or ordered with cash on delivery, before their turn in
 * a campaign to people who had not paid (lib/broadcasts/payment-groups). Backlog 180: one who completed the WhatsApp form before
 * their turn in a campaign to people who had not (lib/broadcasts/send-recheck).
 */
export const MISSING_VALUE_SKIP_CODE = -4701;
export const MEDIA_LINK_SKIP_CODE = -4702;
export const ALREADY_PAID_SKIP_CODE = -4703;
export const ALREADY_PAID_SKIP_MESSAGE = 'Already paid or ordered';
export const FORM_COMPLETED_SKIP_CODE = -4705;
export const FORM_COMPLETED_SKIP_MESSAGE = 'Already completed the form';
/** Left out because they did what the campaign asks for: stored as failed, but no failure to tag or to follow up. */
export const DONE_SINCE_SKIP_CODES: readonly number[] = [ALREADY_PAID_SKIP_CODE, FORM_COMPLETED_SKIP_CODE];
/**
 * Backlog 95 (lib/broadcasts/price-refusals): Meta's answers about a maximum price, stored on a campaign's person as the
 * negative of Meta's code and only while CAMPAIGN_PRICE_REFUSALS_ENABLED is on. So a row written with it off, which has
 * Meta's own code, is retried as before, and the web needs no switch. PRICE_ROUTE_CODE and
 * PRICE_NO_PHONE_CODE may be retried: once the maximum price is removed at Meta, both people can be reached.
 */
export const MAX_PRICE_ROUTE_CODE = 131061;
export const PRICE_ROUTE_CODE = -131061;
export const PRICE_NO_PHONE_CODE = -131062;
export const PRICE_COUNTRY_CODE = -131065;
export const PRICE_NOT_DELIVERED_CODE = -131066;
/**
 * Backlog 70 b (lib/broadcasts/held-messages): a message Meta held to check the reactions and then dropped, stored on the campaign's
 * person as the negative of Meta's code. Without the hold, both codes keep their usual meaning and are stored as they are.
 * The first may be retried once the template can be sent again; the second is about the whole business and is final.
 */
export const HELD_TEMPLATE_DROPPED_CODE = -132015;
export const HELD_BUSINESS_DROPPED_CODE = -135000;
/** The SMS provider, the operator or our own check before the call refused this person's SMS (v2.3-b): final for the campaign. */
export const SMS_PROVIDER_REFUSED_CODE = -4704;
/** Failed for good in this campaign: never picked up by "Retry failed". Bodhinox's own skips are final here too. */
export const FINAL_RECIPIENT_CODES: ReadonlySet<number> = new Set([MARKETING_LIMIT_CODE, CANNOT_RECEIVE_CODE, MISSING_VALUE_SKIP_CODE, MEDIA_LINK_SKIP_CODE, ...DONE_SINCE_SKIP_CODES,
  PRICE_COUNTRY_CODE, PRICE_NOT_DELIVERED_CODE, HELD_BUSINESS_DROPPED_CODE, SMS_PROVIDER_REFUSED_CODE]);
/** Data-client `.or()` filter keeping recipient rows that are not a final refusal (resume and retry). */
export const RETRYABLE_RECIPIENT_FILTER = `error_code.is.null,and(${[...FINAL_RECIPIENT_CODES].map((code) => `error_code.neq.${code}`).join(',')})`;
/** Template statuses a campaign must not start or go on sending with. */
export const UNSENDABLE_TEMPLATE_STATUSES: ReadonlySet<string> = new Set(['PAUSED', 'DISABLED', 'REJECTED']);
/** The account issue a 131042 refusal puts on the WABA's numbers (lib/whatsapp/account-issue), shown for a day. */
export const PAYMENT_ISSUE_EVENT = 'PAYMENT_ISSUE';
/** Stored on a recipient whose send outcome is unknown; staff resolve it on the campaign page (re-exported by broadcast-core). */
export const UNCERTAIN_SEND_MESSAGE = 'Send outcome uncertain; reconcile with Meta before retrying';

export function haltReasonForCode(code: number | null | undefined): CampaignHaltReason | null {
  if (code === SPAM_LIMIT_CODE) return 'spam_limit';
  if (code === PAYMENT_ISSUE_CODE) return 'payment_issue';
  if (code !== null && code !== undefined && TEMPLATE_UNAVAILABLE_CODES.has(code)) return 'template_unavailable';
  return null;
}

/** The stored reason for one of the PRICE_ codes, or null for any other. */
export function priceRefusalMessage(code: number): string | null {
  if (code === PRICE_ROUTE_CODE)
    return 'Not sent: this template has a maximum price set at Meta, and Meta refuses such a template on the normal route (131061).';
  if (code === PRICE_NO_PHONE_CODE)
    return 'Not sent: this person has not shared a phone number, and Meta does not send this template without one (131062).';
  if (code === PRICE_COUNTRY_CODE)
    return "Not sent: Meta does not send templates with a maximum price to this person's country (131065). Not retried in this campaign.";
  if (code === PRICE_NOT_DELIVERED_CODE)
    return 'Not delivered: Meta did not deliver this message because of its price or the quality of the template (131066). Not retried in this campaign.';
  return null;
}

/** True when the stored template may not be sent (paused, disabled or rejected by Meta). */
export function templateUnavailable(row: { status?: string | null } | null | undefined): boolean {
  return !!row?.status && UNSENDABLE_TEMPLATE_STATUSES.has(row.status.toUpperCase());
}

/** The stored reason for a recipient Meta refused for good, or null for any other code. */
export function finalRecipientMessage(code: number | null | undefined): string | null {
  if (code === MARKETING_LIMIT_CODE)
    return "Not delivered: Meta's marketing message limit for this person was reached (131049). Not retried in this campaign.";
  if (code === CANNOT_RECEIVE_CODE)
    return 'Not delivered: this number cannot receive WhatsApp messages (not on WhatsApp or an outdated app) (131026).';
  return null;
}
