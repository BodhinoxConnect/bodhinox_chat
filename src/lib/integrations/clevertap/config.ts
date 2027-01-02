// Backlog 276: the CleverTap connection: the switch, the fixed lists and limits (no node imports: the proxy and the browser read this file).
// While CLEVERTAP_ENABLED is anything but exactly 'true': every CleverTap address answers 404 (only Disconnect still works), the card hides
// itself, and the worker sends and applies nothing.

/** On only when CLEVERTAP_ENABLED is exactly 'true' (web and worker). */
export function clevertapEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CLEVERTAP_ENABLED === 'true';
}

/** CleverTap's own list (docs/integrations/clevertap.md): the host comes from here, never from what somebody typed. */
export const CLEVERTAP_HOSTS = {
  in1: 'in1.api.clevertap.com', sg1: 'sg1.api.clevertap.com', us1: 'us1.api.clevertap.com',
  aps3: 'aps3.api.clevertap.com', mec1: 'mec1.api.clevertap.com', eu1: 'api.clevertap.com',
} as const;
export type ClevertapRegion = keyof typeof CLEVERTAP_HOSTS;
export const CLEVERTAP_REGIONS = Object.keys(CLEVERTAP_HOSTS) as ClevertapRegion[];

export const CLEVERTAP_FIELDS = ['name', 'phone', 'email', 'city', 'tags', 'opt_in'] as const;
export type ClevertapField = (typeof CLEVERTAP_FIELDS)[number];
export const CLEVERTAP_EVENTS = ['message_in', 'message_status', 'order', 'form'] as const;
export type ClevertapEvent = (typeof CLEVERTAP_EVENTS)[number];

export const CLEVERTAP_PUSH_JOB = 'clevertap.push';
export const CLEVERTAP_RECEIVE_JOB = 'clevertap.receive';
export const HOOK_PATH = '/api/hooks/clevertap/';
export const HOOK_SECRET_HEADER = 'x-bodhinox-secret';
export const HOOK_KEY_RE = /^[A-Za-z0-9_-]{32}$/;
export const HOOK_MAX_BYTES = 1_048_576;
export const HOOK_MAX_PROFILES = 1_000;
export const HOOK_LIMIT_PER_IP = { limit: 600, windowMs: 60_000 } as const;
export const HOOK_LIMIT_PER_MINUTE = { limit: 300, windowMs: 60_000 } as const;
/** The same person in the same call counts once for this long: CleverTap repeats a call it got no answer to, and sends no id with it. */
export const HOOK_REPEAT_HOURS = 24;

/** CleverTap's limits: 1,000 records in an upload, 100 profiles in a delete request. */
export const UPLOAD_MAX = 1_000;
export const DELETE_MAX = 100;

export const CLEVERTAP_ERROR_CODES = ['invalid_request', 'invalid_key', 'unreachable', 'unexpected_answer', 'not_connected'] as const;
export type ClevertapErrorCode = (typeof CLEVERTAP_ERROR_CODES)[number];

/** Why a person in a webhook call was skipped or failed (receipts, translated in Settings). */
export const CLEVERTAP_RECEIPT_REASONS = [
  'contact_unknown', 'contact_blocked', 'contact_opted_out', 'tag_unknown', 'flow_unavailable', 'flow_busy', 'flow_entry_limit', 'bot_paused',
  'number_unavailable', 'plan_locked', 'switched_off', 'workspace_suspended', 'values_expired', 'internal_error',
] as const;
export type ClevertapReceiptReason = (typeof CLEVERTAP_RECEIPT_REASONS)[number];
