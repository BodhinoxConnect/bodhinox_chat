// Report kinds, formats and the lowest role each kind's data is visible to.
// Pure (no database or server imports), so the reports UI can share it.

/** Kinds a member can request or schedule by name (each has a fixed layout). */
export const REPORT_KINDS = [
  'campaign_daily', 'campaign_summary', 'member_campaigns', 'agent_performance',
  'product_summary', 'service_summary', 'commerce_daily', 'ads_summary', 'call_summary', 'ticket_summary',
] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** WhatsApp call counts per day and number (v2.0-f); only while WHATSAPP_CALLING_ENABLED is on. */
export const CALL_SUMMARY_KIND = 'call_summary' as const;

/** Customer tickets opened, solved and gone overdue per day (v2.2-e); only while CUSTOMER_TICKETS_ENABLED is on. */
export const TICKET_SUMMARY_KIND = 'ticket_summary' as const;

/** False only for call_summary while calling is off and ticket_summary while tickets are off (then refused like an unknown kind). */
export function kindAvailable(kind: string, callsOn: boolean, ticketsOn = false): boolean {
  return (kind !== CALL_SUMMARY_KIND || callsOn) && (kind !== TICKET_SUMMARY_KIND || ticketsOn);
}

/** The kinds the request and schedule menus offer; `managesChats`: the member has Manage in Chats (everyChannelKind). */
export function requestableKinds(callsOn: boolean, ticketsOn = false, managesChats = true): ReportKind[] {
  return REPORT_KINDS.filter((kind) => kindAvailable(kind, callsOn, ticketsOn) && (managesChats || !everyChannelKind(kind)));
}

/**
 * A run built from a saved report definition (analytics_saved_reports): its
 * metrics, grouping and channel travel in the run's params. Only a saved
 * report's schedule produces it, never a direct request.
 */
export const SAVED_REPORT_KIND = 'saved_report' as const;
/** A message log export (v1.3-n, src/lib/reports). Only its own route makes one: never requested by name or scheduled. */
export const MESSAGE_LOG_KIND = 'message_log' as const;
/** Every kind a report_runs row can hold (a schedule holds all but message_log). */
export const RUN_KINDS = [...REPORT_KINDS, SAVED_REPORT_KIND, MESSAGE_LOG_KIND] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** The formats offered while Excel files are off. */
export const REPORT_FORMATS = ['csv', 'pdf'] as const;
/** Excel files (v3.0-e); offered only while REPORT_XLSX_ENABLED is on. */
export const XLSX_FORMAT = 'xlsx' as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number] | typeof XLSX_FORMAT;

/** The formats a request, schedule or saved report may ask for now. */
export function reportFormats(xlsxOn: boolean): ReportFormat[] {
  return xlsxOn ? [...REPORT_FORMATS, XLSX_FORMAT] : [...REPORT_FORMATS];
}

/** False only for xlsx while Excel files are off (it is then refused like an unknown format). */
export function formatAvailable(format: ReportFormat, xlsxOn: boolean): boolean {
  return format !== XLSX_FORMAT || xlsxOn;
}

export type ShareRole = 'viewer' | 'agent' | 'admin';
export const SHARE_ROLES: readonly ShareRole[] = ['viewer', 'agent', 'admin'];

/**
 * The lowest role that sees each kind's data on the live analytics endpoints
 * (campaigns, agents and appointment stats for viewers; commerce for agents).
 * Requesting and downloading reports still require admin; this bounds sharing
 * only: a share's min_role can never be below it. Saved reports hold
 * conversation, message and member counts, which viewers see live.
 */
export const KIND_MIN_ROLE: Record<RunKind, ShareRole> = {
  campaign_daily: 'viewer',
  campaign_summary: 'viewer',
  member_campaigns: 'viewer',
  agent_performance: 'viewer',
  service_summary: 'viewer',
  product_summary: 'agent',
  commerce_daily: 'agent',
  // Attributed revenue comes from orders and payment links (agent+).
  ads_summary: 'agent',
  // Call counts for every number (the worker builds it unlimited). Live, an agent or viewer limited to
  // some numbers sees only those, and a share has no per-number rule, so only roles that always see
  // every number (admin, owner) may open a shared call summary.
  call_summary: 'admin',
  saved_report: 'viewer',
  // Customers' phone numbers and, when the admin asked for it, message text.
  message_log: 'admin',
  // Counts every ticket, also those on chats an agent or viewer may not see.
  ticket_summary: 'admin',
};

/** A file with a line for every number or chat, whoever opens it: a custom role needs Manage in Chats too (reports.ts kindRoleAllows). */
export const everyChannelKind = (kind: string): boolean => kind === CALL_SUMMARY_KIND || kind === MESSAGE_LOG_KIND;

/** False for a message log export: it holds customers' numbers, so every download is checked against contacts.export. */
export const isShareableKind = (kind: RunKind): boolean => kind !== MESSAGE_LOG_KIND;

const RANK: Record<ShareRole, number> = { viewer: 0, agent: 1, admin: 2 };

/** The share roles allowed for a kind (at least its live minimum); none for a kind that cannot be shared. */
export function shareRolesFor(kind: RunKind): ShareRole[] {
  return !isShareableKind(kind) ? [] : SHARE_ROLES.filter((role) => RANK[role] >= RANK[KIND_MIN_ROLE[kind]]);
}

/** A kind that can be requested or scheduled by name. */
export function isReportKind(value: unknown): value is ReportKind {
  return typeof value === 'string' && (REPORT_KINDS as readonly string[]).includes(value);
}

/** Any kind a stored run or schedule may carry. */
export function isRunKind(value: unknown): value is RunKind {
  return typeof value === 'string' && (RUN_KINDS as readonly string[]).includes(value);
}

/** Any format a stored run, schedule or saved report may carry; whether it may be asked for now is formatAvailable. */
export function isReportFormat(value: unknown): value is ReportFormat {
  return value === 'csv' || value === 'pdf' || value === XLSX_FORMAT;
}

/** A stored format column, csv when unset. */
export function storedFormat(value: unknown): ReportFormat {
  return isReportFormat(value) ? value : 'csv';
}
