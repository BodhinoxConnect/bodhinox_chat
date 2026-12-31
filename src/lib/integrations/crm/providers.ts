// CRM connections (v2.1-d): names, statuses and shapes both the server and the browser use. No secrets, no server imports.
import type { CrmAiWriteField } from './ai-write-fields';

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

/** contact_push, record_refresh (v2.1-h), chat_log and ai_summary (v2.1-i), call_log (v2.1-j), ai_update (v3.4-e) have a job today; the others are for later batches. */
export const CRM_SYNC_KINDS = ['contact_push', 'record_refresh', 'chat_log', 'ai_summary', 'call_log', 'chat_link', 'contact_update', 'ai_update'] as const;
export type CrmSyncKind = (typeof CRM_SYNC_KINDS)[number];
/** left-b: queues the next page of "Send existing contacts". A job only; it never has a log row. */
export const CRM_BACKFILL_KIND = 'backfill_page';

export type CrmConnectionStatus = 'active' | 'token_invalid';
export const CRM_LOG_STATUSES = ['working', 'done', 'skipped', 'failed', 'unknown'] as const;
export type CrmLogStatus = (typeof CRM_LOG_STATUSES)[number];

/** Every code a crm_sync_log row can carry (Crm.codes.* in the translations). */
export const CRM_LOG_CODES = [
  'linked', 'several_matches', 'created', 'marked_sent', 'no_phone', 'turned_off', 'workspace_paused', 'possible_match', 'contact_gone', 'reconnect_needed',
  'already_exists', 'rejected', 'not_allowed', 'rate_limited', 'unreachable', 'blocked', 'outcome_unknown',
  'missing_required_field', 'invalid_value', 'unverified_match', 'api_disabled', 'validation_rule', 'field_not_found',
  // v2.1-i: chat and summary notes.
  'not_linked', 'nothing_new', 'opted_out',
  // v2.1-k.
  'link_written',
  // left-b.
  'updated', 'starting_point',
] as const;
export type CrmLogCode = (typeof CRM_LOG_CODES)[number];

/** Refusals of the routes and ?crm_result= values of the callback (Crm.errors.* in the translations). */
export const CRM_ERROR_CODES = [
  'not_enabled', 'signed_out', 'forbidden', 'denied', 'invalid_state', 'auth', 'missing_scopes', 'plan_limit', 'provider_unreachable',
  'save_failed', 'not_connected', 'reconnect_needed', 'invalid_request', 'not_retryable', 'not_linked', 'no_phone', 'needs_review',
  'api_disabled', 'missing_permission', 'no_refresh_token', 'host_not_allowed', 'too_many_fields',
  // Connecting with keys (v2.1-g).
  'invalid_host', 'invalid_keys', 'invalid_activity_code', 'activity_required_fields', 'unexpected_answer', 'no_permission',
  // left-b.
  'backfill_running',
  // v3.4-e.
  'ai_list_too_long',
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
/** v2.1-h: one CRM field shown beside the chat. The label is the CRM's own. */
export interface CrmDisplayField { name: string; label: string }
export const CRM_DISPLAY_FIELDS_MAX = 8;

export interface CrmConnectionDto {
  status: CrmConnectionStatus;
  connected_at: string;
  /** The rest is for admins; other members get null. */
  settings: {
    external_label: string;
    push_new_contacts: boolean;
    field_map: CrmFieldMapEntry[];
    display_fields: CrmDisplayField[];
    /** v2.1-k: the CRM text field that receives the open-chat link; null = off. */
    chat_link_field: string | null;
    /** v2.1-k: false when the connection lacks the access the chat link needs (Zoho: sign in again for it). */
    chat_link_ready: boolean;
    last_error_code: string | null;
    last_synced_at: string | null;
    /** The choices made at sign-in, for a CRM that has them (Salesforce). */
    provider_options?: Record<string, string>;
    /** v2.1-i: present only while CRM_CHAT_LOG_ENABLED is on. */
    chat_log?: { log_chats: boolean; log_ai_summaries: boolean };
    /** v2.1-j: present only while WhatsApp calling is on. */
    call_log?: { log_calls: boolean; call_recording_links: boolean };
    /** left-b: present only while CRM_BACKFILL_ENABLED is on. changes_ready: false when the connection may not change records. */
    backfill?: { push_contact_changes: boolean; changes_ready: boolean };
    /** v3.4-d: names among display_fields that the AI may use when it answers customers. Present only while AI_CRM_READ_ENABLED is on. */
    ai_read_fields?: string[];
    /** v3.4-e: the fields the AI may propose a new value for. Present only while AI_CRM_WRITE_ENABLED is on. */
    ai_write_fields?: CrmAiWriteField[];
  } | null;
}
export interface CrmProviderDto { provider: CrmProvider; available: boolean; connection: CrmConnectionDto | null }

/** left-b: one run of "Send existing contacts". Counts only. */
export interface CrmBackfillRunDto {
  id: string; status: 'running' | 'done' | 'stopped'; queued: number; cap: number; stop_code: string | null; created_at: string; finished_at: string | null;
}
export const CRM_BACKFILL_STOP_CODES = ['cap_reached', 'reconnect_needed', 'workspace_paused', 'stopped_by_admin', 'stalled'] as const;
/** What a run would send: how many contacts and which fields. */
export interface CrmBackfillPreview {
  eligible: number;
  will_send: number;
  cap: number;
  fields: { core: readonly CrmCoreSource[]; custom: { name: string; target: string }[] };
  run: CrmBackfillRunDto | null;
}

/** Why the details beside the chat are not complete (v2.1-h). Older values stay visible. */
export const CRM_PANEL_ERRORS = ['record_missing', 'fields_refused', 'unreachable'] as const;
export type CrmPanelError = (typeof CRM_PANEL_ERRORS)[number];
/** One connected CRM beside the chat: GET /api/contacts/<id>/crm. */
export interface CrmPanelRecord {
  provider: CrmProvider;
  connection: CrmConnectionStatus;
  linked: boolean;
  name: string | null;
  owner: string | null;
  stage: string | null;
  company: string | null;
  last_activity: string | null;
  extra: { label: string; value: string }[];
  url: string | null;
  error: CrmPanelError | null;
  synced_at: string | null;
  tried_at: string | null;
  stale: boolean;
  /** How the last try to add this contact ended. */
  push: { status: CrmLogStatus; code: string | null; updated_at: string } | null;
  has_phone: boolean;
  /** Agents and above, while the connection works. */
  can_act: boolean;
}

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
