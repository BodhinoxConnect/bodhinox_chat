// v2.3-a: the shapes and fixed codes of SMS (no node imports, the browser reads this too).

export const SMS_PROVIDERS = ['exotel'] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];
export const SMS_REGIONS = ['in', 'sg'] as const;
export type SmsRegion = (typeof SMS_REGIONS)[number];
export const SMS_SENDER_USES = ['service', 'promotional'] as const;
export type SmsSenderUse = (typeof SMS_SENDER_USES)[number];
export const SMS_CATEGORIES = ['promotional', 'service_implicit', 'transactional'] as const;
export type SmsCategory = (typeof SMS_CATEGORIES)[number];
/** The DLT variable tags. */
export const SMS_TAGS = ['url', 'numeric', 'cbn', 'email', 'alphanumeric', 'urlott'] as const;
export type SmsTag = (typeof SMS_TAGS)[number];
export interface SmsVariable { name: string; tag: SmsTag }

export type SmsStatus = 'queued' | 'accepted' | 'delivered' | 'failed' | 'unclear' | 'skipped';
export type SmsSource = 'test' | 'campaign' | 'flow' | 'store_rule' | 'fallback' | 'shop_code';

/** Why the text could not be built from the template and the values. */
export const SMS_RENDER_CODES = ['missing_value', 'invalid_number_value', 'invalid_phone_value', 'invalid_email_value', 'link_not_allowed',
  'contact_details_in_value', 'value_too_long', 'text_too_long', 'invalid_value'] as const;
export type SmsRenderCode = (typeof SMS_RENDER_CODES)[number];

/** Why the provider or the operator refused, from the adapter. */
export const SMS_PROVIDER_CODES = ['key_invalid', 'rate_limited', 'no_balance', 'account_not_ready', 'rejected', 'blocked', 'do_not_disturb', 'opted_out',
  'invalid_number', 'phone_unreachable', 'spam_blocked', 'sender_not_registered', 'entity_not_registered', 'template_mismatch', 'dlt_blocked',
  'provider_failed'] as const;
export type SmsProviderCode = (typeof SMS_PROVIDER_CODES)[number];

/** Why a contact may not get an SMS (./consent). 'opted_out' is also the provider's own answer. */
export const SMS_REFUSALS = ['contact_blocked', 'opted_out', 'no_consent'] as const;
export type SmsRefusal = (typeof SMS_REFUSALS)[number];

/** Every reason_code of an sms_messages row (shown translated in Settings). */
export const SMS_REASON_CODES = [...SMS_RENDER_CODES, ...SMS_PROVIDER_CODES,
  'sms_off', 'workspace_paused', 'not_in_plan', 'not_connected', 'template_archived', 'no_phone', 'daily_limit', 'staging_refused', 'outcome_unknown',
  // The typed number of a test went with the erasure of a contact; our own error before the call, on the last attempt.
  'number_removed', 'internal_error', 'contact_blocked', 'no_consent', 'waited_too_long',
  // The store event ended while its SMS waited: an order was placed, the cart emptied, the rule changed.
  'notice_stopped'] as const;
export type SmsReasonCode = (typeof SMS_REASON_CODES)[number];

/** Refusals the /api/sms routes answer with (besides SMS_RENDER_CODES on a test). */
export const SMS_ERROR_CODES = ['invalid_request', 'invalid_key', 'account_refused', 'unreachable', 'unexpected_answer', 'not_connected', 'key_invalid',
  'not_found', 'sender_exists', 'sender_in_use', 'sender_unknown', 'sender_wrong_use', 'template_exists', 'invalid_body', 'variables_mismatch',
  'url_host_required', 'invalid_phone', 'template_archived'] as const;
export type SmsErrorCode = (typeof SMS_ERROR_CODES)[number];

export interface SmsCredentials { accountSid: string; region: SmsRegion; apiKey: string; apiToken: string }
export interface SmsOutgoing {
  /** 91 and ten digits. */
  to: string;
  text: string;
  unicode: boolean;
  header: string;
  entityId: string;
  templateId: string;
  category: SmsCategory;
  /** Null: no delivery report is asked for. */
  reportUrl: string | null;
  /** Our own id, given back in the provider's records. */
  reference: string | null;
}
/** A delivery state as the provider names it, reduced to ids and codes. */
export interface SmsReport { providerMessageId: string; state: 'accepted' | 'delivered' | 'failed'; providerCode: string | null; reason: SmsProviderCode | null }

export type SmsCheck = 'ok' | 'invalid_key' | 'account_refused' | 'unreachable' | 'unexpected_answer';
export interface SmsAdapter {
  /** Calls per minute the provider allows one account. */
  ratePerMinute: number;
  /** A read-only call that proves the key. */
  check(credentials: SmsCredentials): Promise<SmsCheck>;
  /** One call for one person. Throws SmsRefusedError for a definite refusal; any other error means the outcome is unclear. */
  send(credentials: SmsCredentials, message: SmsOutgoing, timeoutMs?: number): Promise<{ providerMessageId: string; providerCode: string | null }>;
  /** Null for a report that says nothing we know. */
  readReport(fields: Record<string, unknown>): SmsReport | null;
  /** Null when the provider does not know the id or did not answer. */
  fetchStatus(credentials: SmsCredentials, providerMessageId: string): Promise<SmsReport | null>;
}
