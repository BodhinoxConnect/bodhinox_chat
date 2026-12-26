/**
 * Retargeting outcomes for a "Campaign" audience condition. Shared by the
 * filter engine and the segment builder (client), so it imports nothing.
 *
 * Recipient statuses only move forward (sent → delivered → read → replied),
 * so "delivered" also covers read and replied. `not_read` = received but
 * never read; `not_received` = in the campaign but never got it (failed or
 * still pending), or not in it at all. `read_not_replied` and
 * `delivered_not_read` are exactly one status; `clicked` = tapped the
 * campaign's tracked link (any status).
 */
export const CAMPAIGN_OUTCOMES = [
  'received', 'delivered', 'read', 'replied', 'failed', 'not_read', 'not_received', 'read_not_replied', 'delivered_not_read', 'clicked',
] as const;
export type CampaignOutcome = (typeof CAMPAIGN_OUTCOMES)[number];

/** What an SMS campaign can tell (v2.3-b): there is no read, reply or click, so "not read" would be everybody. */
export const SMS_CAMPAIGN_OUTCOMES: readonly CampaignOutcome[] = ['received', 'delivered', 'failed', 'not_received'];

/** The Contacts segment text of a result. For an SMS, "received" is only what the provider took, so it reads "was sent it". */
export const campaignOpKey = (channel: string | undefined, op: CampaignOutcome) =>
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
 * v3.1-b (AUDIENCE_TOOLS_ENABLED): two more retargeting facts. `campaign_button`: tapped the reply button with exactly
 * this label on a campaign's message; `form_answer`: chose this option of a form's choice question.
 */
export const CAMPAIGN_BUTTON_OPS = ['tapped'] as const;
export const FORM_ANSWER_OPS = ['answered'] as const;
/** Longest button label a condition may name (Meta allows 25 characters on a template button). */
export const BUTTON_LABEL_MAX = 60;
