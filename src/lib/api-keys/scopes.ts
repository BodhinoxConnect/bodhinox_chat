// ============================================================
// API key scopes — pure, unit-testable, no I/O.
//
// Authorization for the public API is *scopes-only*: a key's
// capabilities are defined entirely by the scopes granted to it at
// creation, independent of the role of the user who minted it. (We
// still gate *key creation* at admin+, so only trusted members can
// hand out capabilities — see the management routes.)
//
// A scope is `<resource>:<action>`. Endpoints declare the single
// scope they require; `requireApiKey(request, scope)` enforces it.
// Adding a capability = one entry here + the endpoint that checks
// it. No migration needed (the DB stores scopes as a free `text[]`).
// ============================================================

export const API_SCOPES = [
  'messages:send',
  'messages:read',
  'contacts:read',
  'contacts:write',
  'conversations:read',
  'broadcasts:send',
  'webhooks:manage',
  'calls:read',
  'calls:write',
  'templates:read',
  'flows:read',
  'lists:read',
  'lists:write',
  'media:read',
  'media:write',
  'health:read',
  'charges:read',
  'usage:read',
  'deals:read',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

/** The calling scopes (v2.0-g), shown in Settings only while calling is on. */
export const CALL_SCOPES: readonly ApiScope[] = ['calls:read', 'calls:write'];

/** The scopes of the public API additions (v3.2-e), given to a new key only while API_V1_EXTRAS_ENABLED is on. */
export const EXTRA_SCOPES: readonly ApiScope[] = ['lists:read', 'lists:write', 'media:read', 'media:write'];

/** The scopes of the account reports (backlog 280), given to a new key only while API_V1_REPORTS_ENABLED is on. */
export const REPORT_SCOPES: readonly ApiScope[] = ['health:read', 'charges:read', 'usage:read', 'deals:read'];

/** Human-readable descriptions, surfaced in the key-creation UI. */
export const SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  'messages:send': 'Send WhatsApp messages',
  'messages:read': 'Read messages and their delivery status',
  'contacts:read': 'List and read contacts',
  'contacts:write': 'Create and update contacts',
  'conversations:read': 'List and read conversations',
  'broadcasts:send': 'Launch broadcast campaigns',
  'webhooks:manage': 'Register and manage outbound event webhooks',
  'calls:read': 'Read WhatsApp calls and call permissions',
  'calls:write': 'Ask a contact for permission to call',
  'templates:read': 'List message template names and their approval status',
  'flows:read': 'List flows and their status',
  'lists:read': 'Read lists and segments',
  'lists:write': 'Add and remove list members',
  'media:read': 'Download the files of messages',
  'media:write': 'Upload files to send, and delete them',
  'health:read': 'Read the quality and sending limit of WhatsApp numbers',
  'charges:read': 'Read what WhatsApp messages cost',
  'usage:read': 'Read the plan, its limits and the AI credits used',
  'deals:read': 'List sales pipelines and read their numbers',
};

/** Type-narrow an unknown value into a valid `ApiScope`. */
export function isApiScope(value: unknown): value is ApiScope {
  return (
    typeof value === 'string' &&
    (API_SCOPES as readonly string[]).includes(value)
  );
}

/**
 * Validate and de-duplicate a caller-supplied scope list. Returns
 * the cleaned list, or `null` if any entry is not a known scope
 * (callers turn that into a 400). An empty input is valid — it
 * yields a key that authenticates but can't do anything beyond the
 * scope-free endpoints (e.g. `GET /api/v1/me`).
 */
export function normalizeScopes(input: unknown): ApiScope[] | null {
  if (!Array.isArray(input)) return null;
  const out: ApiScope[] = [];
  for (const entry of input) {
    if (!isApiScope(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * True iff `granted` contains `required`. The single source of
 * truth for "is this key allowed to do X?" — both `requireApiKey`
 * and any future inline check should call this rather than poking
 * at the array directly.
 */
export function hasScope(
  granted: readonly string[],
  required: ApiScope
): boolean {
  return granted.includes(required);
}
