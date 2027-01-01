/**
 * The one catalogue of why a WhatsApp message failed (v1.1-g; v1.3-l added codes and Bodhinox's
 * own refusals). Maps Meta's send error codes (verified against Meta's error-code page, 2026-12-17) to a reason, a
 * group, whether trying again can help, and an optional action. Pure, no imports, client-safe.
 *
 * No text lives here: titles and advice are translation keys (messages/*.json, namespace
 * FailureReasons: groups.<group>, reasons.<id>.title / .advice, retry.<retry>, actions.<action>).
 * Meta's own error text is never shown or stored through this catalogue.
 */

export type FailureGroup =
  | 'meta_limit' | 'payment' | 'window_closed' | 'recipient' | 'template'
  | 'media' | 'account' | 'connection' | 'our_side' | 'unknown';
export type FailureRetry = 'now' | 'later' | 'after_customer_replies' | 'never';
export type FailureAction =
  | 'send_template' | 'open_meta_billing' | 'open_whatsapp_manager' | 'open_templates'
  | 'reconnect_number' | 'check_meta_status' | 'review_on_campaign';

export type FailureReasonId =
  | 'app_rate_limit' | 'account_rate_limit' | 'throughput_limit' | 'pair_rate_limit' | 'spam_rate_limit'
  | 'marketing_limit' | 'marketing_not_delivered' | 'classification_limit' | 'experiment_holdout'
  | 'payment_method' | 'payments_terms'
  | 'window_closed'
  | 'cannot_receive' | 'marketing_opt_out' | 'blocked_by_business' | 'same_number'
  | 'template_params' | 'template_missing' | 'template_text_too_long' | 'template_policy' | 'template_paused'
  | 'template_disabled' | 'marketing_disabled' | 'form_blocked' | 'form_throttled'
  | 'media_upload' | 'media_download' | 'unsupported_type'
  | 'account_restricted' | 'country_restricted' | 'account_maintenance' | 'number_not_registered'
  | 'number_deleted' | 'display_name'
  | 'token_invalid' | 'permission' | 'meta_temporary'
  | 'invalid_request' | 'outcome_unclear'
  // v1.3-l: Bodhinox's own refusals, and a template Meta is still syncing.
  | 'template_syncing' | 'instagram_window_closed' | 'workspace_suspended' | 'plan_limit' | 'bot_paused'
  | 'number_disconnected' | 'instagram_disconnected' | 'connection_lost'
  | 'no_code' | 'unlisted_code'
  // v3.1-a: people a campaign skipped (send-refusal-codes MISSING_VALUE_SKIP_CODE, MEDIA_LINK_SKIP_CODE); backlog 347: ALREADY_PAID_SKIP_CODE; 180: FORM_COMPLETED_SKIP_CODE.
  | 'campaign_missing_value' | 'campaign_media_link' | 'campaign_already_paid' | 'campaign_form_completed'
  // Backlog 95: Meta's answers about a maximum price to a campaign (send-refusal-codes PRICE_ROUTE_CODE and the next three).
  | 'campaign_price_route' | 'campaign_price_no_phone' | 'campaign_price_country' | 'campaign_price_not_delivered'
  // Backlog 70 b: messages Meta held and then dropped (send-refusal-codes HELD_TEMPLATE_DROPPED_CODE, HELD_BUSINESS_DROPPED_CODE).
  | 'campaign_held_template' | 'campaign_held_business'
  // v2.3-b: the SMS provider or the operator refused the SMS (SMS_PROVIDER_REFUSED_CODE).
  | 'sms_refused';

export interface FailureReason {
  id: FailureReasonId;
  group: FailureGroup;
  retry: FailureRetry;
  action?: FailureAction;
}

/** Display order of the groups. */
export const FAILURE_GROUPS: readonly FailureGroup[] = [
  'meta_limit', 'payment', 'window_closed', 'recipient', 'template', 'media', 'account', 'connection', 'our_side', 'unknown',
];

const r = (id: FailureReasonId, group: FailureGroup, retry: FailureRetry, action?: FailureAction): FailureReason =>
  (action ? { id, group, retry, action } : { id, group, retry });

export const FAILURE_REASONS: Record<FailureReasonId, FailureReason> = {
  app_rate_limit: r('app_rate_limit', 'meta_limit', 'later'),
  account_rate_limit: r('account_rate_limit', 'meta_limit', 'later'),
  throughput_limit: r('throughput_limit', 'meta_limit', 'later'),
  pair_rate_limit: r('pair_rate_limit', 'meta_limit', 'later'),
  spam_rate_limit: r('spam_rate_limit', 'meta_limit', 'later', 'open_whatsapp_manager'),
  marketing_limit: r('marketing_limit', 'meta_limit', 'later'),
  marketing_not_delivered: r('marketing_not_delivered', 'meta_limit', 'later'),
  classification_limit: r('classification_limit', 'meta_limit', 'later'),
  experiment_holdout: r('experiment_holdout', 'meta_limit', 'never'),
  payment_method: r('payment_method', 'payment', 'later', 'open_meta_billing'),
  payments_terms: r('payments_terms', 'payment', 'later', 'open_whatsapp_manager'),
  window_closed: r('window_closed', 'window_closed', 'after_customer_replies', 'send_template'),
  cannot_receive: r('cannot_receive', 'recipient', 'never'),
  marketing_opt_out: r('marketing_opt_out', 'recipient', 'never'),
  blocked_by_business: r('blocked_by_business', 'recipient', 'never'),
  same_number: r('same_number', 'recipient', 'never'),
  template_params: r('template_params', 'template', 'never', 'open_templates'),
  template_missing: r('template_missing', 'template', 'never', 'open_templates'),
  template_text_too_long: r('template_text_too_long', 'template', 'never', 'open_templates'),
  template_policy: r('template_policy', 'template', 'never', 'open_templates'),
  template_paused: r('template_paused', 'template', 'later', 'open_templates'),
  template_disabled: r('template_disabled', 'template', 'never', 'open_templates'),
  marketing_disabled: r('marketing_disabled', 'template', 'never', 'open_whatsapp_manager'),
  form_blocked: r('form_blocked', 'template', 'never'),
  form_throttled: r('form_throttled', 'template', 'later'),
  media_upload: r('media_upload', 'media', 'never'),
  media_download: r('media_download', 'media', 'never'),
  unsupported_type: r('unsupported_type', 'media', 'never'),
  account_restricted: r('account_restricted', 'account', 'never', 'open_whatsapp_manager'),
  country_restricted: r('country_restricted', 'account', 'never'),
  account_maintenance: r('account_maintenance', 'account', 'later'),
  number_not_registered: r('number_not_registered', 'account', 'never', 'reconnect_number'),
  number_deleted: r('number_deleted', 'account', 'never', 'reconnect_number'),
  display_name: r('display_name', 'account', 'never', 'open_whatsapp_manager'),
  token_invalid: r('token_invalid', 'connection', 'never', 'reconnect_number'),
  permission: r('permission', 'connection', 'never', 'reconnect_number'),
  meta_temporary: r('meta_temporary', 'connection', 'later', 'check_meta_status'),
  invalid_request: r('invalid_request', 'our_side', 'never'),
  outcome_unclear: r('outcome_unclear', 'our_side', 'never', 'review_on_campaign'),
  template_syncing: r('template_syncing', 'template', 'later'),
  instagram_window_closed: r('instagram_window_closed', 'window_closed', 'after_customer_replies'),
  workspace_suspended: r('workspace_suspended', 'account', 'never'),
  plan_limit: r('plan_limit', 'account', 'never'),
  bot_paused: r('bot_paused', 'our_side', 'never'),
  number_disconnected: r('number_disconnected', 'connection', 'never', 'reconnect_number'),
  instagram_disconnected: r('instagram_disconnected', 'connection', 'never'),
  connection_lost: r('connection_lost', 'our_side', 'never'),
  no_code: r('no_code', 'unknown', 'never'),
  unlisted_code: r('unlisted_code', 'unknown', 'never'),
  campaign_missing_value: r('campaign_missing_value', 'our_side', 'never'),
  campaign_media_link: r('campaign_media_link', 'media', 'never'),
  campaign_already_paid: r('campaign_already_paid', 'our_side', 'never'),
  campaign_form_completed: r('campaign_form_completed', 'our_side', 'never'),
  campaign_price_route: r('campaign_price_route', 'template', 'later', 'open_whatsapp_manager'),
  campaign_price_no_phone: r('campaign_price_no_phone', 'recipient', 'later'),
  campaign_price_country: r('campaign_price_country', 'template', 'never'),
  campaign_price_not_delivered: r('campaign_price_not_delivered', 'meta_limit', 'never'),
  campaign_held_template: r('campaign_held_template', 'template', 'later', 'open_templates'),
  campaign_held_business: r('campaign_held_business', 'account', 'never', 'open_whatsapp_manager'),
  sms_refused: r('sms_refused', 'recipient', 'never'),
};

/** Meta error code -> reason. Codes 200..299 (permission errors) are matched by range in failureReasonFor. */
export const FAILURE_CODE_REASON: Readonly<Record<number, FailureReasonId>> = {
  4: 'app_rate_limit',
  80007: 'account_rate_limit',
  130429: 'throughput_limit',
  131056: 'pair_rate_limit',
  131048: 'spam_rate_limit',
  131049: 'marketing_limit',
  131066: 'marketing_not_delivered',
  131064: 'classification_limit',
  130472: 'experiment_holdout',
  131042: 'payment_method',
  134011: 'payments_terms',
  131047: 'window_closed',
  131026: 'cannot_receive',
  131050: 'marketing_opt_out',
  130403: 'blocked_by_business',
  131021: 'same_number',
  132000: 'template_params',
  132012: 'template_params',
  132018: 'template_params',
  132001: 'template_missing',
  132005: 'template_text_too_long',
  132007: 'template_policy',
  132015: 'template_paused',
  132016: 'template_disabled',
  131063: 'marketing_disabled',
  132068: 'form_blocked',
  132069: 'form_throttled',
  131053: 'media_upload',
  131052: 'media_download',
  131051: 'unsupported_type',
  368: 'account_restricted',
  131031: 'account_restricted',
  130497: 'country_restricted',
  131057: 'account_maintenance',
  131045: 'number_not_registered',
  133010: 'number_not_registered',
  33: 'number_deleted',
  131037: 'display_name',
  0: 'token_invalid',
  190: 'token_invalid',
  3: 'permission',
  10: 'permission',
  131005: 'permission',
  1: 'meta_temporary',
  2: 'meta_temporary',
  131000: 'meta_temporary',
  131016: 'meta_temporary',
  133004: 'meta_temporary',
  100: 'invalid_request',
  131008: 'invalid_request',
  131009: 'invalid_request',
  135000: 'invalid_request',
  131055: 'invalid_request',
  134100: 'invalid_request',
  134101: 'template_syncing',
  134102: 'marketing_disabled',
  133000: 'number_not_registered',
  133006: 'number_not_registered',
  2494100: 'account_maintenance',
  // Bodhinox's own campaign skips; Meta's codes are never negative.
  [-4701]: 'campaign_missing_value',
  [-4702]: 'campaign_media_link',
  [-4703]: 'campaign_already_paid',
  [-4705]: 'campaign_form_completed',
  // Meta's answers about a maximum price, stored as negative codes (backlog 95).
  [-131061]: 'campaign_price_route',
  [-131062]: 'campaign_price_no_phone',
  [-131065]: 'campaign_price_country',
  [-131066]: 'campaign_price_not_delivered',
  // Held by Meta and then dropped (backlog 70 b).
  [-132015]: 'campaign_held_template',
  [-135000]: 'campaign_held_business',
  [-4704]: 'sms_refused',
};

/**
 * Bodhinox's own refusal codes (what the send route answers) -> reason. `channel_not_supported` is left
 * out on purpose: on Instagram and website chat it means "not this kind of message", which the route's own text says.
 */
export const OWN_REFUSAL_REASON: Readonly<Record<string, FailureReasonId>> = {
  window_closed: 'window_closed',
  instagram_window_closed: 'instagram_window_closed',
  workspace_manual_blocked: 'workspace_suspended',
  workspace_admin_suspended: 'workspace_suspended',
  workspace_closing: 'workspace_suspended',
  plan_limit: 'plan_limit',
  limit_reached: 'plan_limit',
  bot_paused: 'bot_paused',
  whatsapp_number_disconnected: 'number_disconnected',
  whatsapp_not_configured: 'number_disconnected',
  whatsapp_number_unavailable: 'number_disconnected',
  whatsapp_number_none: 'number_disconnected',
  instagram_token_invalid: 'instagram_disconnected',
  instagram_permission_missing: 'instagram_disconnected',
  instagram_account_disconnected: 'instagram_disconnected',
  contact_blocked: 'blocked_by_business',
};

/** The reason for one of Bodhinox's own refusal codes, or null for anything not listed. */
export function ownRefusalReasonFor(code: unknown): FailureReason | null {
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(OWN_REFUSAL_REASON, code)) return null;
  return FAILURE_REASONS[OWN_REFUSAL_REASON[code]];
}

/**
 * The reason for a failed send: an uncertain outcome wins over any code; no (or a non-integer) code is
 * no_code; a listed code its reason; 200..299 permission; anything else unlisted_code.
 */
export function failureReasonFor(code: number | null | undefined, opts?: { uncertain?: boolean }): FailureReason {
  if (opts?.uncertain) return FAILURE_REASONS.outcome_unclear;
  if (code === null || code === undefined || !Number.isInteger(code)) return FAILURE_REASONS.no_code;
  const id = Object.prototype.hasOwnProperty.call(FAILURE_CODE_REASON, code) ? FAILURE_CODE_REASON[code] : undefined;
  if (id) return FAILURE_REASONS[id];
  if (code >= 200 && code <= 299) return FAILURE_REASONS.permission;
  return FAILURE_REASONS.unlisted_code;
}

/** Fixed external pages for some actions. The others are steps inside the app (lib/inbox/message-failure). */
export const FAILURE_ACTION_URLS: Partial<Record<FailureAction, string>> = {
  // Same value as META_BILLING_URL in src/lib/analytics/message-costs.ts.
  open_meta_billing: 'https://business.facebook.com/latest/billing_hub/',
  check_meta_status: 'https://metastatus.com/whatsapp-business-api',
  // Unverified deep link: WhatsApp Manager's home in Meta Business Suite (Meta may move it).
  open_whatsapp_manager: 'https://business.facebook.com/latest/whatsapp_manager/',
};
