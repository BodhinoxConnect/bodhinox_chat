/**
 * Retargeting outcomes for a "Campaign" audience condition. Shared by the
 * filter engine and the segment builder (client), so it imports nothing.
 *
 * Recipient statuses only move forward (sent → delivered → read → replied),
 * so "delivered" also covers read and replied. `not_read` = received but
 * never read; `not_received` = in the campaign but never got it (failed or
 * still pending), or not in it at all. `read_not_replied` and
 * `delivered_not_read` are exactly one status; `clicked` = tapped the
 * campaign's tracked link (any status). People skipped because they had already
 * paid (stored as failed) are in neither `failed` nor `not_received`.
 */
export const CAMPAIGN_OUTCOMES = [
  'received', 'delivered', 'read', 'replied', 'failed', 'not_read', 'not_received', 'read_not_replied', 'delivered_not_read', 'clicked',
] as const;
export type CampaignOutcome = (typeof CAMPAIGN_OUTCOMES)[number];

/** What an SMS campaign can tell (v2.3-b): there is no read, reply or click, so "not read" would be everybody. */
export const SMS_CAMPAIGN_OUTCOMES: readonly CampaignOutcome[] = ['received', 'delivered', 'failed', 'not_received'];

/** The Contacts segment text of a result. For an SMS, "received" is only what the provider took, so it reads "was sent it". */
export const campaignOpKey = (channel: string | undefined, op: CampaignOutcome | PaymentGroup) =>
  channel === 'sms' && (op === 'received' || op === 'not_received') ? `campaignOpsSms.${op}` as const : `campaignOps.${op}` as const;

/** Recipient statuses that match each outcome (`not_received` is the negation of `received`; `clicked` is any status with a click). */
export const OUTCOME_STATUSES: Record<CampaignOutcome, readonly string[]> = {
  received: ['sent', 'delivered', 'read', 'replied'],
  delivered: ['delivered', 'read', 'replied'],
  read: ['read', 'replied'],
  replied: ['replied'],
  failed: ['failed'],
  not_read: ['sent', 'delivered'],
  not_received: ['sent', 'delivered', 'read', 'replied'],
  read_not_replied: ['read'],
  delivered_not_read: ['delivered'],
  clicked: ['sent', 'delivered', 'read', 'replied', 'failed'],
};

/** The "Create segment from this result" buttons on a finished campaign report. */
export const SEGMENT_RESULTS = ['read_not_replied', 'delivered_not_read', 'failed', 'clicked'] as const satisfies readonly CampaignOutcome[];
export type SegmentResult = (typeof SEGMENT_RESULTS)[number];

/**
 * Backlog 347 (CAMPAIGN_PAYMENT_RESULTS_ENABLED): who paid after a campaign, and who did not. More values of the same
 * condition, kept apart from the outcomes above because they come from orders and payment links, not from the
 * recipient's status, and are offered only while the switch is on. Defined in lib/broadcasts/payment-groups.
 */
export const PAYMENT_GROUPS = ['paid', 'payment_pending', 'payment_failed', 'did_not_buy'] as const;
export type PaymentGroup = (typeof PAYMENT_GROUPS)[number];
export const UNPAID_GROUPS = ['payment_pending', 'payment_failed', 'did_not_buy'] as const satisfies readonly PaymentGroup[];
export const isPaymentGroup = (value: unknown): value is PaymentGroup =>
  typeof value === 'string' && (PAYMENT_GROUPS as readonly string[]).includes(value);

/**
 * v3.1-b (AUDIENCE_TOOLS_ENABLED): two more retargeting facts. `campaign_button`: tapped the reply button with exactly
 * this label on a campaign's message; `form_answer`: chose this option of a form's choice question.
 */
export const CAMPAIGN_BUTTON_OPS = ['tapped'] as const;
export const FORM_ANSWER_OPS = ['answered'] as const;
/**
 * Backlog 180 (FORM_REPORTS_ENABLED): completed a WhatsApp form, or was sent it at least `waitHours` ago and never completed it.
 * Made on the form's report. The choices of the waiting time, in hours; the server takes whole days, at most 30.
 */
export const FORM_STATUS_OPS = ['completed', 'not_completed'] as const;
export const FORM_WAIT_HOURS = [24, 72, 168, 336] as const;
export const FORM_WAIT_MAX_HOURS = 720;
/** Longest button label a condition may name (Meta allows 25 characters on a template button). */
export const BUTTON_LABEL_MAX = 60;
