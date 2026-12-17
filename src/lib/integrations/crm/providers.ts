// CRM connections (v2.1-d): names, statuses and shapes both the server and the browser use. No secrets, no server imports.

export const CRM_PROVIDERS = ['hubspot', 'zoho', 'salesforce', 'leadsquared'] as const;
export type CrmProvider = (typeof CRM_PROVIDERS)[number];

/** Product names, the same in every language. */
export const CRM_PROVIDER_NAMES: Record<CrmProvider, string> = {
  hubspot: 'HubSpot', zoho: 'Zoho CRM', salesforce: 'Salesforce', leadsquared: 'LeadSquared',
};
/** oauth: the admin signs in at the provider. keys: the admin pastes API keys. */
export const CRM_PROVIDER_AUTH: Record<CrmProvider, 'oauth' | 'keys'> = {
  hubspot: 'oauth', zoho: 'oauth', salesforce: 'oauth', leadsquared: 'keys',
};

export const isCrmProvider = (value: unknown): value is CrmProvider =>
  typeof value === 'string' && (CRM_PROVIDERS as readonly string[]).includes(value);

/** Only contact_push has a job today; the others are for v2.1-h, i and j. */
export const CRM_SYNC_KINDS = ['contact_push', 'record_refresh', 'chat_log', 'ai_summary', 'call_log', 'chat_link'] as const;
export type CrmSyncKind = (typeof CRM_SYNC_KINDS)[number];

export type CrmConnectionStatus = 'active' | 'token_invalid';
export const CRM_LOG_STATUSES = ['working', 'done', 'skipped', 'failed', 'unknown'] as const;
export type CrmLogStatus = (typeof CRM_LOG_STATUSES)[number];

/** Every code a crm_sync_log row can carry (Crm.codes.* in the translations). */
export const CRM_LOG_CODES = [
  'linked', 'several_matches', 'created', 'marked_sent', 'no_phone', 'turned_off', 'workspace_paused', 'possible_match', 'contact_gone', 'reconnect_needed',
  'already_exists', 'rejected', 'not_allowed', 'rate_limited', 'unreachable', 'blocked', 'outcome_unknown',
  'missing_required_field', 'invalid_value', 'unverified_match', 'api_disabled', 'validation_rule', 'field_not_found',
] as const;
export type CrmLogCode = (typeof CRM_LOG_CODES)[number];

/** Refusals of the routes and ?crm_result= values of the callback (Crm.errors.* in the translations). */
export const CRM_ERROR_CODES = [
  'not_enabled', 'signed_out', 'forbidden', 'denied', 'invalid_state', 'auth', 'missing_scopes', 'plan_limit', 'provider_unreachable',
  'save_failed', 'not_connected', 'reconnect_needed', 'invalid_request', 'not_retryable',
  'api_disabled', 'missing_permission', 'no_refresh_token', 'host_not_allowed', 'too_many_fields',
  // Connecting with keys (v2.1-g).
  'invalid_host', 'invalid_keys', 'invalid_activity_code', 'activity_required_fields', 'unexpected_answer', 'no_permission',
] as const;
export type CrmErrorCode = (typeof CRM_ERROR_CODES)[number];

/** The contact details sent by default. */
export const CRM_CORE_SOURCES = ['first_name', 'last_name', 'phone', 'email', 'company', 'city'] as const;
export type CrmCoreSource = (typeof CRM_CORE_SOURCES)[number];

export type CrmFieldType = 'text' | 'number';
export interface CrmField { name: string; label: string; type: CrmFieldType }
/** One extra field: a custom field of the workspace and the CRM field it fills. */
export interface CrmFieldMapEntry { custom_field_id: string; target: string; type: CrmFieldType }
export const CRM_FIELD_MAP_MAX = 20;

export interface CrmConnectionDto {
  status: CrmConnectionStatus;
  connected_at: string;
  /** The rest is for admins; other members get null. */
  settings: {
    external_label: string;
    push_new_contacts: boolean;
    field_map: CrmFieldMapEntry[];
    last_error_code: string | null;
    last_synced_at: string | null;
    /** The choices made at sign-in, for a CRM that has them (Salesforce). */
    provider_options?: Record<string, string>;
  } | null;
}
export interface CrmProviderDto { provider: CrmProvider; available: boolean; connection: CrmConnectionDto | null }

export interface CrmLogRow {
  id: string;
  kind: CrmSyncKind;
  status: CrmLogStatus;
  code: string | null;
  contact: { id: string; name: string | null } | null;
  record_url: string | null;
  created_at: string;
  updated_at: string;
  can_retry: boolean;
}
export interface CrmLogPage { items: CrmLogRow[]; total: number; page: number; page_size: number }
