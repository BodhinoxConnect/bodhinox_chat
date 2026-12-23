/**
 * Switches for safer personalised campaigns (v3.1-a). Each is off unless exactly "true". No imports: client-safe.
 *
 * CAMPAIGN_FALLBACK_VALUES_ENABLED: a fallback text per variable, and "skip people with a missing value" or "send with the
 * value left empty" for the rest.
 * CAMPAIGN_MEDIA_PER_PERSON_ENABLED: a CSV column gives each person their own picture or file for the template header.
 *
 * Both are read on the web service only (campaign creation, drafts, the test send and GET /api/broadcasts/personalise); set
 * them on the worker too so the two do not drift. The worker acts on what is stored on the campaign and its recipients, so a
 * campaign created while a switch was on finishes correctly after it is turned off. There is no build variable: the wizard
 * asks GET /api/broadcasts/personalise and shows nothing new when it answers 404.
 * Off: a create request that carries a fallback, "skip" or a media column is refused, drafts drop them, and campaigns are
 * created and sent as before.
 */
export function campaignFallbackValuesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_FALLBACK_VALUES_ENABLED === 'true';
}

export function campaignMediaPerPersonEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_MEDIA_PER_PERSON_ENABLED === 'true';
}

/** What happens to a person whose value is missing and has no fallback text (broadcasts.missing_value_mode). */
export type MissingValueMode = 'skip' | 'send_empty';

/** Stored on a person skipped for a missing value (error_code MISSING_VALUE_SKIP_CODE). */
export const MISSING_VALUE_SKIP_MESSAGE = 'Skipped: a value for this person was missing and no fallback text was set';
