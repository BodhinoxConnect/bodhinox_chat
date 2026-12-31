// ie-g: IndiaMART leads (the switch, the fixed codes and the intervals; no node imports, the browser reads this too).
// INDIAMART_ENABLED (exactly "true"; Bodhinox-Worker first, then Bodhinox-Web; default off). Off: no pull is queued, a queued job ends
// before any query or call, an auto-reply already queued settles 'disabled', every /api/integrations/indiamart route answers 404 except
// DELETE (disconnecting and deleting an enquiry still work) and the settings card hides itself.

type Env = Record<string, string | undefined>;

/** On only when INDIAMART_ENABLED is exactly 'true'. */
export function indiamartEnabled(env: Env = process.env): boolean {
  return env.INDIAMART_ENABLED === 'true';
}

export const INDIAMART_PULL_JOB = 'indiamart.pull';
export const INDIAMART_FOLLOWUP_JOB = 'indiamart.lead_followup';

const MINUTE = 60_000;
/** IndiaMART advises a pull every 10 to 15 minutes and refuses two within 5. */
export const PULL_INTERVAL_MS = 10 * MINUTE;
/** The shortest gap we leave between two calls with one key: IndiaMART's 5 minutes and one spare. */
export const MIN_CALL_GAP_MS = 6 * MINUTE;
/** Each pull starts this much before the end of the last one, as IndiaMART's guide advises. */
export const OVERLAP_MS = 5 * MINUTE;
export const FIRST_LOOKBACK_MS = 24 * 60 * MINUTE;
export const MAX_WINDOW_MS = 24 * 60 * MINUTE;
/** The shortest time asked for after answers that were too large to read. */
export const MIN_WINDOW_MS = 15 * MINUTE;
/** IndiaMART refuses a window longer than 7 days. */
export const MAX_LOOKBACK_MS = 7 * 24 * 60 * MINUTE - MINUTE;
/** An answer later than this is no longer an answer: nothing is sent. */
export const FOLLOWUP_MAX_AGE_MS = 24 * 60 * MINUTE;

/** What a template variable can show. */
export const INDIAMART_TEMPLATE_FIELDS = ['sender_name', 'first_name', 'company', 'product', 'city'] as const;
export type IndiamartTemplateField = (typeof INDIAMART_TEMPLATE_FIELDS)[number];

/** IndiaMART's enquiry types: direct enquiry, buy-lead, phone call, catalogue view, WhatsApp enquiry. */
export const INDIAMART_QUERY_TYPES = ['W', 'B', 'P', 'BIZ', 'WA'] as const;
/** The types whose buyer wrote to us. A phone call or a catalogue view is stored and never messaged. */
export const ANSWERED_QUERY_TYPES: readonly string[] = ['W', 'B', 'WA'];

/** Refusals the routes answer with. */
export const INDIAMART_ERROR_CODES = [
  'invalid_request', 'invalid_key', 'consent_required', 'template_not_found', 'template_not_on_number', 'template_refused',
  'number_not_found', 'variables_invalid', 'not_connected', 'key_in_use', 'rate_limited', 'unreachable',
] as const;
export type IndiamartErrorCode = (typeof INDIAMART_ERROR_CODES)[number];

/** Why the last pull brought nothing (indiamart_connections.last_error_code). */
export const INDIAMART_PULL_ERROR_CODES = [
  'key_invalid', 'key_unreadable', 'rate_limited', 'unreachable', 'unexpected_answer', 'too_many_at_once', 'not_stored',
] as const;
export type IndiamartPullErrorCode = (typeof INDIAMART_PULL_ERROR_CODES)[number];

export const INDIAMART_FOLLOWUP_STATUSES = ['queued', 'sent', 'skipped', 'failed', 'unclear'] as const;
export type IndiamartFollowupStatus = (typeof INDIAMART_FOLLOWUP_STATUSES)[number];

/** Why no auto-reply went out, or why its outcome is not known (indiamart_leads.followup_reason). */
export const INDIAMART_FOLLOWUP_REASONS = [
  'type_not_answered', 'lead_too_old', 'disabled', 'lead_erased', 'workspace_suspended', 'not_connected', 'connection_changed', 'rule_disabled',
  'no_consent',
  'no_phone', 'contact_missing', 'contact_blocked', 'contact_opted_out', 'marketing_off', 'recent_followup', 'missing_value', 'bot_paused',
  'number_unavailable', 'template_not_found', 'template_refused', 'provider_rejected', 'outcome_unknown', 'error',
] as const;
export type IndiamartFollowupReason = (typeof INDIAMART_FOLLOWUP_REASONS)[number];
