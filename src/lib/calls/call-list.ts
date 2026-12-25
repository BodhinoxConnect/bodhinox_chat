// Call history (v2.0-d): reads of whatsapp_calls for /inbox/calls, the chat thread, the contact timeline, the
// missed-call marks in the conversation list and the CSV export. Read only, behind WHATSAPP_CALLING_ENABLED
// (checked at the routes and in src/lib/events/timeline.ts).
//
// App role (withTenant), so RLS applies and the session descriptions cannot be read (column grant): name every
// column, never c.*. Meta's call id, error code and status are never returned. Logs and the audit row carry
// counts only.
//
// Who sees a call: exactly the members who see its conversation (agent visibility and number access). A call with
// no conversation (a deleted chat, or a caller with no chat on that number when it rang) is visible to owners and
// admins, and to the member who answered it while they may still work on that number.
//
// "Returned": a missed incoming call from a known contact with any later outgoing or answered call with that
// contact. No time limit, and a message reply does not count. The reports' "returned within an hour"
// (src/lib/analytics/calls.ts) is a different, narrower figure.
import { Prisma } from '@prisma/client';

import { workspaceTimezone } from '@/lib/analytics/range';
import { csvCell, MAX_EXPORT_ROWS } from '@/lib/audience/export';
import { requireFeature } from '@/lib/billing/entitlements';
import { can } from '@/lib/auth/permissions';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { toZonedIso } from '@/lib/time/workspace-time';
import type { CallStatus } from '@/lib/whatsapp/calling/state';
import { CallError } from './errors';
import { callRecordingEnabled } from './recording-flag';
import { callTranscriptsConfigured } from './transcript-flag';
import { CALL_TRANSCRIPT_STALE_MINUTES, transcriptState, type CallTranscriptState, type TranscriptStateRow } from './transcript-limits';

export const CALL_TABS = ['all', 'missed', 'incoming', 'outgoing'] as const;
export type CallTab = (typeof CALL_TABS)[number];
/** ca1-e: which calls the Calls page asks for. Read only with include=voice (src/lib/voice/call-list.ts). */
export const CALL_SOURCES = ['all', 'whatsapp', 'voice'] as const;
export type CallSource = (typeof CALL_SOURCES)[number];
export const CALL_PAGE_SIZE = 30;
export const CALL_PAGE_MAX = 100;
export const MAX_CALL_RANGE_DAYS = 366;
/** The conversation list marks a missed call that nobody returned for this long. */
export const MISSED_MARK_HOURS = 48;
const MISSED_MARK_LIMIT = 500;

export interface CallListItem {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatus;
  started_at: string;
  accepted_at: string | null;
  ended_at: string | null;
  /** Talk time of a call that ended; null while live, when never answered, and when its real end is unknown. */
  duration_seconds: number | null;
  ring_seconds: number | null;
  /** Missed incoming calls only; null for every other call. */
  returned: boolean | null;
  conversation_id: string | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
  number: { id: string; label: string };
  answered_by: { id: string; name: string | null } | null;
  /** left-a: only on a call that came in outside the number's calling hours. */
  outside_hours?: true;
  /**
   * v2.0-e: the call's recording once it is being prepared or ready. Absent while recording is switched off.
   * v2.0-e2: `transcript` is set when there is one or one can be asked for; the text itself is never in the list.
   */
  recording?: { status: 'processing' | 'ready'; duration_seconds: number | null; partial: boolean; transcript?: CallTranscriptState } | null;
}

/**
 * A position in the list. `p` is the Missed tab's phase (0 unreturned, 1 returned; 0 on the other tabs);
 * a cursor without `at` and `id` starts its phase.
 */
export interface CallCursor { p: 0 | 1; at?: string; id?: string }

export interface CallFilter {
  tab: CallTab;
  numberId: string | null;
  agentId: string | null;
  contactId: string | null;
  conversationId: string | null;
  from: Date | null;
  /** Exclusive. */
  to: Date | null;
  limit: number;
  cursor: CallCursor | null;
  /** ca1-e, for the combined list only (listCalls never reads them); absent unless the request names them. */
  source?: CallSource;
  lineId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
/** A cursor's time is always the UTC microsecond text CURSOR_AT builds. */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCallCursor(cursor: CallCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function decodeCallCursor(value: string | null): CallCursor | null {
  if (!value) return null;
  let parsed: Partial<CallCursor> | null = null;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<CallCursor> | null;
  } catch {
    // Refused below.
  }
  if (parsed && typeof parsed === 'object' && (parsed.p === 0 || parsed.p === 1)) {
    const { p, at, id } = parsed;
    if (at === undefined && id === undefined) return { p };
    if (typeof at === 'string' && typeof id === 'string' && UUID.test(id) && CURSOR_TIME.test(at)) {
      // Refuses a day that does not exist (31 February), which Date would roll over and PostgreSQL would reject.
      const instant = new Date(at);
      if (!Number.isNaN(instant.getTime()) && instant.toISOString().slice(0, 19) === at.slice(0, 19)) return { p, at, id };
    }
  }
  throw new CallError('invalid_cursor', 400);
}

/** The list filter of a request. Throws CallError invalid_filter or invalid_cursor (400). */
export function parseCallFilter(params: URLSearchParams): CallFilter {
  const invalid = () => new CallError('invalid_filter', 400);
  const uuid = (key: string) => {
    const value = params.get(key);
    if (!value) return null;
    if (!UUID.test(value)) throw invalid();
    return value;
  };
  const instant = (key: string) => {
    const value = params.get(key);
    if (!value) return null;
    const date = INSTANT.test(value) ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) throw invalid();
    return date;
  };
  const tab = (params.get('tab') || 'all') as CallTab;
  if (!CALL_TABS.includes(tab)) throw invalid();
  const from = instant('from');
  const to = instant('to');
  // An hour of slack: a range of whole local days across a clock change is up to an hour longer.
  if (from && to && (from >= to || to.getTime() - from.getTime() > MAX_CALL_RANGE_DAYS * 86_400_000 + 3_600_000)) throw invalid();
  const rawLimit = params.get('limit');
  const limit = rawLimit ? Number(/^\d{1,3}$/.test(rawLimit) ? rawLimit : Number.NaN) : CALL_PAGE_SIZE;
  if (!(limit >= 1 && limit <= CALL_PAGE_MAX)) throw invalid();
  // Names of the combined list only: without include=voice they are ignored, as they were before it.
  const combined = params.get('include') === 'voice';
  const source = combined ? params.get('source') as CallSource | null : null;
  if (source && !CALL_SOURCES.includes(source)) throw invalid();
  const lineId = combined ? uuid('line_id') : null;
  return {
    tab, numberId: uuid('number_id'), agentId: uuid('agent_id'), contactId: uuid('contact_id'),
    conversationId: uuid('conversation_id'), from, to, limit, cursor: decodeCallCursor(params.get('cursor')),
    ...(source ? { source } : {}), ...(lineId ? { lineId } : {}),
  };
}

const SESSION_ROLE = `COALESCE(NULLIF(current_setting('app.account_role', true), ''), 'owner')`;
const ALIAS = /^[a-z_][a-z0-9_]*$/;
function assertAlias(alias: string): void {
  if (!ALIAS.test(alias)) throw new Error('Invalid SQL alias');
}

/** SQL boolean: the member of this tenant transaction may see call row `alias` (the rule at the top of this file). */
export function callVisibleSql(alias: string): string {
  assertAlias(alias);
  return `((${alias}.conversation_id IS NOT NULL AND EXISTS (SELECT 1 FROM conversations cv
      WHERE cv.account_id = ${alias}.account_id AND cv.id = ${alias}.conversation_id AND ${conversationVisibleSql('cv')}))
    OR (${alias}.conversation_id IS NULL
      AND (${SESSION_ROLE} NOT IN ('agent','viewer')
        OR (${alias}.answered_by = app_user_id()
          AND member_channel_allows(${alias}.account_id, app_user_id(), ${SESSION_ROLE}, 'whatsapp', ${alias}.whatsapp_config_id, NULL)))))`;
}

/** SQL boolean for a missed incoming call row `alias`: a later call with the same contact reached them. An
 * outgoing one counts only when Meta placed it: a refused or unclear dial keeps its 'pending/' id. */
export function callReturnedSql(alias: string): string {
  assertAlias(alias);
  return `(EXISTS (SELECT 1 FROM whatsapp_calls rc
    WHERE rc.account_id = ${alias}.account_id AND rc.contact_id = ${alias}.contact_id AND rc.started_at > ${alias}.started_at
      AND (rc.accepted_at IS NOT NULL
        OR (rc.direction = 'outbound' AND rc.meta_call_id NOT LIKE 'pending/%' AND rc.error_code IS NULL))))`;
}

const VISIBLE = Prisma.raw(callVisibleSql('c'));
const RETURNED = Prisma.raw(callReturnedSql('c'));
const MISSED = Prisma.sql`c.direction = 'inbound' AND c.status = 'missed'`;
/** Full precision: a millisecond cursor would skip calls started within the same millisecond. */
export const CURSOR_AT = Prisma.raw(`to_char(c.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

interface CallRow {
  id: string; direction: CallListItem['direction']; status: CallStatus;
  started_at: Date; cursor_at: string; accepted_at: Date | null; ended_at: Date | null;
  duration_seconds: number | null; ring_seconds: number | null; returned: boolean | null;
  conversation_id: string | null; contact_id: string | null; contact_name: string | null; contact_phone: string | null;
  number_id: string; number_label: string | null; answered_by: string | null; answered_by_name: string | null;
  outside_hours: boolean;
  // Only while call recording is on (callSelect).
  recording_status?: 'processing' | 'ready' | null; recording_seconds?: number | null; recording_partial?: boolean | null;
  transcript?: (TranscriptStateRow & { enabled: boolean }) | null;
}

/** The rows of toItem; the recording columns and join exist only while call recording is switched on. */
const callSelect = (recording = callRecordingEnabled()) => Prisma.sql`
  SELECT c.id::text AS id, c.direction, c.status, c.started_at, ${CURSOR_AT} AS cursor_at, c.accepted_at, c.ended_at,
    CASE WHEN c.accepted_at IS NOT NULL AND c.status IN ('completed', 'failed')
      THEN COALESCE(c.duration_seconds, GREATEST(0, round(EXTRACT(EPOCH FROM c.ended_at - c.accepted_at)))::int) END AS duration_seconds,
    CASE WHEN c.accepted_at IS NOT NULL THEN GREATEST(0, round(EXTRACT(EPOCH FROM c.accepted_at - c.started_at)))::int
      WHEN c.status = 'missed' THEN GREATEST(0, round(EXTRACT(EPOCH FROM c.ended_at - c.started_at)))::int END AS ring_seconds,
    CASE WHEN ${MISSED} THEN ${RETURNED} END AS returned,
    c.conversation_id::text AS conversation_id, ct.id::text AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone,
    w.id::text AS number_id, COALESCE(NULLIF(w.display_name, ''), w.display_phone_number, w.phone_number_id) AS number_label,
    c.outside_hours, c.answered_by::text AS answered_by,
    (SELECT p.full_name FROM profiles p WHERE p.user_id = c.answered_by LIMIT 1) AS answered_by_name
    ${recording ? Prisma.sql`, rec.status AS recording_status, rec.duration_seconds AS recording_seconds, rec.partial AS recording_partial,
      json_build_object('status', tr.status, 'error_code', tr.error_code, 'requests', tr.requests, 'enabled', COALESCE(trs.transcripts_enabled, false),
        'stale', tr.updated_at < now() - make_interval(mins => ${CALL_TRANSCRIPT_STALE_MINUTES}::int)) AS transcript` : Prisma.empty}
  FROM whatsapp_calls c
  JOIN whatsapp_config w ON w.account_id = c.account_id AND w.id = c.whatsapp_config_id
  LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
  ${recording ? Prisma.sql`LEFT JOIN whatsapp_call_recordings rec ON rec.account_id = c.account_id AND rec.call_id = c.id
    AND rec.status IN ('processing', 'ready')
  LEFT JOIN whatsapp_call_transcripts tr ON tr.account_id = rec.account_id AND tr.recording_id = rec.id
  LEFT JOIN whatsapp_call_recording_settings trs ON trs.account_id = c.account_id` : Prisma.empty}`;

/** Only for a finished recording, and only when there is a transcript or one can be asked for. */
function transcriptOf(row: CallRow, mayAsk: boolean): { transcript?: CallTranscriptState } {
  if (row.recording_status !== 'ready' || !row.transcript) return {};
  const transcript = transcriptState(row.transcript, row.transcript.enabled && mayAsk && callTranscriptsConfigured());
  return transcript.status === 'none' && !transcript.can_request ? {} : { transcript };
}

/** Asking for a transcript needs `ai.assist`. */
export const mayAskForTranscript = async (tx: TenantTransaction, { accountId, role }: TenantContext): Promise<boolean> =>
  role !== undefined && can(tx, { accountId, role }, 'ai.assist');

/** The same for a list, read only when the workspace has transcripts on. */
const mayAskTranscripts = async (tx: TenantTransaction, ctx: TenantContext, rows: CallRow[]): Promise<boolean> =>
  rows.some((row) => row.transcript?.enabled) && mayAskForTranscript(tx, ctx);

function toItem(row: CallRow, mask: boolean, mayAsk: boolean): CallListItem {
  return {
    id: row.id, direction: row.direction, status: row.status,
    started_at: row.started_at.toISOString(),
    accepted_at: row.accepted_at?.toISOString() ?? null,
    ended_at: row.ended_at?.toISOString() ?? null,
    duration_seconds: row.duration_seconds, ring_seconds: row.ring_seconds, returned: row.returned,
    conversation_id: row.conversation_id,
    contact: row.contact_id ? {
      id: row.contact_id,
      name: row.contact_name?.trim() || null,
      phone: row.contact_phone ? (mask ? String(maskContactIdentifier(row.contact_phone)) : row.contact_phone) : null,
    } : null,
    number: { id: row.number_id, label: row.number_label ?? '' },
    answered_by: row.answered_by ? { id: row.answered_by, name: row.answered_by_name?.trim() || null } : null,
    ...(row.outside_hours ? { outside_hours: true as const } : {}),
    ...(row.recording_status === undefined ? {} : {
      recording: row.recording_status
        ? { status: row.recording_status, duration_seconds: row.recording_seconds ?? null, partial: row.recording_partial ?? false, ...transcriptOf(row, mayAsk) } : null,
    }),
  };
}

/** The filter without its page position, for calls `c` of this workspace the member may see. */
function whereFor(accountId: string, f: Omit<CallFilter, 'cursor' | 'limit' | 'source' | 'lineId'>): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`c.account_id = ${accountId}::uuid`, VISIBLE];
  if (f.tab === 'missed') parts.push(MISSED);
  if (f.tab === 'incoming') parts.push(Prisma.sql`c.direction = 'inbound'`);
  if (f.tab === 'outgoing') parts.push(Prisma.sql`c.direction = 'outbound'`);
  if (f.numberId) parts.push(Prisma.sql`c.whatsapp_config_id = ${f.numberId}::uuid`);
  if (f.agentId) parts.push(Prisma.sql`c.answered_by = ${f.agentId}::uuid`);
  if (f.contactId) parts.push(Prisma.sql`c.contact_id = ${f.contactId}::uuid`);
  if (f.conversationId) {
    // A conversation's calls are its contact's calls: naming the contact reads the (account, contact, started_at)
    // index on every chat open instead of walking all the workspace's calls (there is no conversation_id index).
    parts.push(Prisma.sql`c.conversation_id = ${f.conversationId}::uuid AND c.contact_id = (SELECT fc.contact_id FROM conversations fc
      WHERE fc.account_id = ${accountId}::uuid AND fc.id = ${f.conversationId}::uuid)`);
  }
  if (f.from) parts.push(Prisma.sql`c.started_at >= ${f.from.toISOString()}::timestamptz`);
  if (f.to) parts.push(Prisma.sql`c.started_at < ${f.to.toISOString()}::timestamptz`);
  return Prisma.join(parts, ' AND ');
}

/** JIT off for this transaction: the per-row subplans trigger compilation that costs more than the query (see analytics/calls.ts). */
export async function withoutJit(tx: TenantTransaction): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT set_config('jit', 'off', true)`);
}

export interface CallPage { calls: CallListItem[]; next_cursor: string | null }

/** A row of a page with its exact place: the microsecond text and id a cursor holds. */
export interface PlacedCall<T> { at: string; id: string; item: T }

/** The Missed tab's phase of this page (see CallCursor); every other tab has one. */
export const callPhase = (filter: CallFilter): 0 | 1 => (filter.tab === 'missed' ? (filter.cursor?.p ?? 0) : 0);

/** SQL: rows `c` after the cursor, for any table with started_at and a UUID id. Null on a first page. */
export function afterCursorSql({ cursor }: CallFilter): Prisma.Sql | null {
  return cursor?.at && cursor.id ? Prisma.sql`(c.started_at, c.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : null;
}

/** Up to `limit` + 1 WhatsApp calls of the page, newest first, in the caller's tenant transaction (after withoutJit). */
export async function placedCalls(tx: TenantTransaction, ctx: TenantContext, filter: CallFilter): Promise<PlacedCall<CallListItem>[]> {
  const parts = [whereFor(ctx.accountId, filter)];
  if (filter.tab === 'missed') parts.push(callPhase(filter) === 0 ? Prisma.sql`NOT ${RETURNED}` : RETURNED);
  const after = afterCursorSql(filter);
  if (after) parts.push(after);
  const rows = await tx.$queryRaw<CallRow[]>(Prisma.sql`${callSelect()}
      WHERE ${Prisma.join(parts, ' AND ')} ORDER BY c.started_at DESC, c.id DESC LIMIT ${filter.limit + 1}`);
  const mask = await loadPhoneMask(tx, ctx);
  const mayAsk = await mayAskTranscripts(tx, ctx, rows);
  return rows.map((row) => ({ at: row.cursor_at, id: row.id, item: toItem(row, mask, mayAsk) }));
}

/** Whether the Missed tab has any returned WhatsApp call. */
export async function anyReturnedCall(tx: TenantTransaction, ctx: TenantContext, filter: CallFilter): Promise<boolean> {
  const [{ more }] = await tx.$queryRaw<{ more: boolean }[]>(Prisma.sql`
    SELECT EXISTS (SELECT 1 FROM whatsapp_calls c WHERE ${whereFor(ctx.accountId, filter)} AND ${RETURNED}) AS more`);
  return more;
}

/**
 * The page of `rows` (sorted, up to `limit` + 1) and its next cursor. The Missed tab lists every unreturned call before
 * any returned one: when the first phase runs out, the cursor starts the second if it has any call (a short or empty
 * page is not filled up from it).
 */
export async function pageOf<T>(filter: CallFilter, rows: PlacedCall<T>[],
  anyReturned: () => Promise<boolean>): Promise<{ calls: T[]; next_cursor: string | null }> {
  const phase = callPhase(filter);
  const page = rows.slice(0, filter.limit);
  const last = page[page.length - 1];
  let next: CallCursor | null = null;
  if (rows.length > filter.limit && last) next = { p: phase, at: last.at, id: last.id };
  else if (filter.tab === 'missed' && phase === 0 && await anyReturned()) next = { p: 1 };
  return { calls: page.map((row) => row.item), next_cursor: next ? encodeCallCursor(next) : null };
}

/** One page of WhatsApp calls, newest first. With AI calls in it: listAllCalls (src/lib/voice/call-list.ts). */
export async function listCalls(ctx: TenantContext, filter: CallFilter): Promise<CallPage> {
  return withTenant(ctx, async (tx) => {
    await withoutJit(tx);
    return pageOf(filter, await placedCalls(tx, ctx, filter), () => anyReturnedCall(tx, ctx, filter));
  });
}

/** The newest 100 calls of one conversation, for the chat thread (empty for another workspace's or a hidden chat). */
export async function listConversationCalls(ctx: TenantContext, conversationId: string): Promise<CallListItem[]> {
  const params = new URLSearchParams({ conversation_id: conversationId, limit: String(CALL_PAGE_MAX) });
  return (await listCalls(ctx, parseCallFilter(params))).calls;
}

/**
 * A contact's newest 100 calls in [after, before), for one page of the contact timeline. Runs in the caller's
 * tenant transaction.
 */
export async function listContactCallsBetween(tx: TenantTransaction, ctx: TenantContext, contactId: string,
  range: { before: Date | null; after: Date | null }): Promise<CallListItem[]> {
  const where = whereFor(ctx.accountId, {
    tab: 'all', numberId: null, agentId: null, contactId, conversationId: null, from: range.after, to: range.before,
  });
  const rows = await tx.$queryRaw<CallRow[]>(Prisma.sql`${callSelect()}
    WHERE ${where} ORDER BY c.started_at DESC, c.id DESC LIMIT ${CALL_PAGE_MAX}`);
  if (!rows.length) return [];
  const mask = await loadPhoneMask(tx, ctx);
  const mayAsk = await mayAskTranscripts(tx, ctx, rows);
  return rows.map((row) => toItem(row, mask, mayAsk));
}

/** Conversations with a missed call in the last 48 hours that nobody returned (the conversation list's mark). */
export async function missedConversationIds(ctx: TenantContext): Promise<string[]> {
  return withTenant(ctx, async (tx) => {
    await withoutJit(tx);
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c.conversation_id::text AS id FROM whatsapp_calls c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.started_at > now() - make_interval(hours => ${MISSED_MARK_HOURS}::int)
        AND c.conversation_id IS NOT NULL AND ${MISSED} AND NOT ${RETURNED} AND ${VISIBLE}
      GROUP BY c.conversation_id ORDER BY max(c.started_at) DESC LIMIT ${MISSED_MARK_LIMIT}`);
    return rows.map((row) => row.id);
  });
}

const CSV_HEADER = ['Started at', 'Direction', 'Status', 'Returned', 'Contact', 'Phone', 'Number', 'Answered by',
  'Ring seconds', 'Talk seconds', 'Ended at', 'Call ID'];

/** The export file: BOM, CRLF, every cell escaped and formula-safe (csvCell), times in the workspace zone. */
export function callsCsv(calls: readonly CallListItem[], timeZone: string): string {
  const lines = calls.map((call) => [
    toZonedIso(call.started_at, timeZone), call.direction, call.status,
    call.returned === null ? '' : call.returned ? 'yes' : 'no',
    call.contact?.name ?? '', call.contact?.phone ?? '', call.number.label, call.answered_by?.name ?? '',
    call.ring_seconds ?? '', call.duration_seconds ?? '', toZonedIso(call.ended_at, timeZone), call.id,
  ].map(csvCell).join(','));
  return `\uFEFF${[CSV_HEADER.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`;
}

/**
 * Every call of the filter (its cursor and limit are ignored), newest first. The route has checked the admin role,
 * contacts.export and masking. Needs the contact_export plan feature; refused above `maxRows`; audited with the row
 * count only.
 */
export async function exportCallsCsv(ctx: TenantContext & { userId: string }, filter: CallFilter,
  maxRows = MAX_EXPORT_ROWS): Promise<{ csv: string; rows: number }> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'contact_export');
    await withoutJit(tx);
    const where = whereFor(ctx.accountId, filter);
    const [{ count }] = await tx.$queryRaw<{ count: number }[]>(Prisma.sql`SELECT count(*)::int AS count FROM whatsapp_calls c WHERE ${where}`);
    if (count > maxRows) throw new CallError('too_many', 400);
    const rows = await tx.$queryRaw<CallRow[]>(Prisma.sql`${callSelect()} WHERE ${where} ORDER BY c.started_at DESC, c.id DESC`);
    const mask = await loadPhoneMask(tx, ctx);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'calls.export',${JSON.stringify({ rows: rows.length, tab: filter.tab })}::jsonb)`;
    const timeZone = await workspaceTimezone(tx, ctx.accountId);
    return { csv: callsCsv(rows.map((row) => toItem(row, mask, false)), timeZone), rows: rows.length };
  });
}
