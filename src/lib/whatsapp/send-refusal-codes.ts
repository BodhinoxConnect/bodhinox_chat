/**
 * Meta send refusals with a meaning of their own (lib/whatsapp/send-refusals explains each). No imports,
 * so the campaign page can use the codes too.
 */
export type CampaignHaltReason = 'spam_limit' | 'payment_issue' | 'template_unavailable' | 'products_unavailable';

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
 * a campaign to people who had not paid (lib/broadcasts/payment-groups).
 */
export const MISSING_VALUE_SKIP_CODE = -4701;
export const MEDIA_LINK_SKIP_CODE = -4702;
export const ALREADY_PAID_SKIP_CODE = -4703;
export const ALREADY_PAID_SKIP_MESSAGE = 'Already paid or ordered';
/** Failed for good in this campaign: never picked up by "Retry failed". Bodhinox's own skips are final here too. */
export const FINAL_RECIPIENT_CODES: ReadonlySet<number> = new Set([MARKETING_LIMIT_CODE, CANNOT_RECEIVE_CODE, MISSING_VALUE_SKIP_CODE, MEDIA_LINK_SKIP_CODE, ALREADY_PAID_SKIP_CODE]);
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
