/**
 * Reading WhatsApp calls and call permissions through the public API (v2.0-g). Server only; the routes check
 * WHATSAPP_CALLING_ENABLED and the key. A key whose creator is limited to some numbers is refused by requireApiKey, so
 * a working key reads every number of its workspace.
 *
 * Items hold ids, codes and times: never a phone number, a name, Meta's call id, SDP, error text or a recording link.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { parseListParams } from './pagination';
import { badRequest } from './respond';

const CALL_STATUSES = ['ringing', 'dialing', 'accepted', 'completed', 'missed', 'rejected', 'failed', 'unknown'] as const;
const PERMISSION_STATUSES = ['none', 'pending', 'granted', 'declined', 'expired'] as const;

const isUuid = (value: string) => z.uuid().safeParse(value).success;
const asKey = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

// ---- paging --------------------------------------------------------------------------------------------------

/** The position after a row. `at` is the database's own microsecond text: a JS date would skip rows within a millisecond. */
interface Position { at: string; id: string }

const atText = (column: Prisma.Sql) => Prisma.sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const encode = (position: Position) => Buffer.from(JSON.stringify(position)).toString('base64url');

/** Null for anything this module did not issue: the list then starts over, as every v1 list does. */
export function decodeCallCursor(value: string | null): Position | null {
  if (!value) return null;
  try {
    const { at, id } = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Position>;
    if (typeof at !== 'string' || typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) || !isUuid(id)) return null;
    // A real instant, not only its shape (a 31 February would fail in the database).
    return new Date(at).toISOString().slice(0, 19) === at.slice(0, 19) ? { at, id } : null;
  } catch {
    return null;
  }
}

function page<Row extends { id: string; position: string }, Item>(rows: Row[], limit: number, serialize: (row: Row) => Item) {
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return { items: shown.map(serialize), nextCursor: rows.length > limit && last ? encode({ at: last.position, id: last.id }) : null };
}

// ---- filters -------------------------------------------------------------------------------------------------

function oneOf<T extends string>(params: URLSearchParams, name: string, values: readonly T[]): T | null {
  const value = params.get(name);
  if (value === null) return null;
  if (!(values as readonly string[]).includes(value)) throw badRequest(`'${name}' must be one of: ${values.join(', ')}`);
  return value as T;
}

function uuidParam(params: URLSearchParams, name: string): string | null {
  const value = params.get(name);
  if (value !== null && !isUuid(value)) throw badRequest(`'${name}' must be an id`);
  return value;
}

const when = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
function timeParam(params: URLSearchParams, name: string): Date | null {
  const value = params.get(name);
  if (value === null) return null;
  if (!when.safeParse(value).success) throw badRequest(`'${name}' must be an ISO 8601 date or time`);
  return new Date(value);
}

/** The filters and page of GET /api/v1/calls; throws a 400 ApiError for an unusable filter. */
export function parseCallQuery(request: Request) {
  const params = new URL(request.url).searchParams;
  return {
    direction: oneOf(params, 'direction', ['inbound', 'outbound']),
    status: oneOf(params, 'status', CALL_STATUSES),
    contactId: uuidParam(params, 'contact_id'),
    conversationId: uuidParam(params, 'conversation_id'),
    from: timeParam(params, 'from'),
    to: timeParam(params, 'to'),
    limit: parseListParams(request).limit,
    cursor: decodeCallCursor(params.get('cursor')),
  };
}

export function parsePermissionQuery(request: Request) {
  const params = new URL(request.url).searchParams;
  return {
    contactId: uuidParam(params, 'contact_id'),
    status: oneOf(params, 'status', PERMISSION_STATUSES),
    limit: parseListParams(request).limit,
    cursor: decodeCallCursor(params.get('cursor')),
  };
}

// ---- calls ---------------------------------------------------------------------------------------------------

interface CallRow {
  id: string; direction: string; status: string; number_id: string; contact_id: string | null; conversation_id: string | null;
  answered_by: string | null; started_at: Date; accepted_at: Date | null; ended_at: Date | null; duration_seconds: number | null;
  has_recording: boolean; position: string;
}

function serializeCall(row: CallRow) {
  return {
    id: row.id, direction: row.direction, status: row.status, number_id: row.number_id, contact_id: row.contact_id,
    conversation_id: row.conversation_id, answered_by_user_id: row.answered_by, started_at: row.started_at.toISOString(),
    answered_at: row.accepted_at?.toISOString() ?? null, ended_at: row.ended_at?.toISOString() ?? null,
    duration_seconds: row.duration_seconds, has_recording: row.has_recording,
  };
}

const callColumns = () => Prisma.sql`c.id::text AS id, c.direction, c.status, c.whatsapp_config_id::text AS number_id,
  c.contact_id::text AS contact_id, c.conversation_id::text AS conversation_id, c.answered_by::text AS answered_by,
  c.started_at, c.accepted_at, c.ended_at, c.duration_seconds, ${atText(Prisma.sql`c.started_at`)} AS position,
  ${callRecordingEnabled()
    ? Prisma.sql`EXISTS (SELECT 1 FROM whatsapp_call_recordings r
        WHERE r.account_id = c.account_id AND r.call_id = c.id AND r.status = 'ready')`
    : Prisma.sql`false`} AS has_recording`;

export async function listApiCalls(accountId: string, query: ReturnType<typeof parseCallQuery>) {
  const { cursor, limit } = query;
  const rows = await asKey(accountId, (tx) => tx.$queryRaw<CallRow[]>(Prisma.sql`
    SELECT ${callColumns()} FROM whatsapp_calls c
    WHERE c.account_id = ${accountId}::uuid
      ${query.direction ? Prisma.sql`AND c.direction = ${query.direction}` : Prisma.empty}
      ${query.status ? Prisma.sql`AND c.status = ${query.status}` : Prisma.empty}
      ${query.contactId ? Prisma.sql`AND c.contact_id = ${query.contactId}::uuid` : Prisma.empty}
      ${query.conversationId ? Prisma.sql`AND c.conversation_id = ${query.conversationId}::uuid` : Prisma.empty}
      ${query.from ? Prisma.sql`AND c.started_at >= ${query.from}::timestamptz` : Prisma.empty}
      ${query.to ? Prisma.sql`AND c.started_at <= ${query.to}::timestamptz` : Prisma.empty}
      ${cursor ? Prisma.sql`AND (c.started_at, c.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
    ORDER BY c.started_at DESC, c.id DESC LIMIT ${limit + 1}`));
  return page(rows, limit, serializeCall);
}

/** One call of this workspace; null for any other id. */
export async function getApiCall(accountId: string, id: string) {
  if (!isUuid(id)) return null;
  const [row] = await asKey(accountId, (tx) => tx.$queryRaw<CallRow[]>(Prisma.sql`
    SELECT ${callColumns()} FROM whatsapp_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${id}::uuid`));
  return row ? serializeCall(row) : null;
}

// ---- call permissions ----------------------------------------------------------------------------------------

interface PermissionRow {
  id: string; contact_id: string; number_id: string; status: string; is_permanent: boolean; expires_at: Date | null;
  last_request_at: Date | null; last_reply_at: Date | null; updated_at: Date; position: string;
}

function serializeCallPermission(row: PermissionRow) {
  return {
    id: row.id, contact_id: row.contact_id, number_id: row.number_id, status: row.status, is_permanent: row.is_permanent,
    expires_at: row.expires_at?.toISOString() ?? null, last_request_at: row.last_request_at?.toISOString() ?? null,
    last_reply_at: row.last_reply_at?.toISOString() ?? null, updated_at: row.updated_at.toISOString(),
  };
}

/** The SQL twin of effectiveStatus (permissions.ts), so the filter and the shown status cannot disagree. */
const permissionStatus = Prisma.sql`CASE WHEN p.status = 'granted' AND NOT p.is_permanent AND p.expires_at <= now() THEN 'expired' ELSE p.status END`;

/** Empty while calling customers is off: no permission means anything then. */
export async function listApiCallPermissions(accountId: string, query: ReturnType<typeof parsePermissionQuery>) {
  if (!callingOutboundEnabled()) return { items: [], nextCursor: null };
  const { cursor, limit } = query;
  const rows = await asKey(accountId, (tx) => tx.$queryRaw<PermissionRow[]>(Prisma.sql`
    SELECT p.id::text AS id, p.contact_id::text AS contact_id, p.whatsapp_config_id::text AS number_id, ${permissionStatus} AS status,
      p.is_permanent, p.expires_at, p.last_request_at, p.last_reply_at, p.updated_at, ${atText(Prisma.sql`p.updated_at`)} AS position
    FROM whatsapp_call_permissions p
    WHERE p.account_id = ${accountId}::uuid
      ${query.contactId ? Prisma.sql`AND p.contact_id = ${query.contactId}::uuid` : Prisma.empty}
      ${query.status ? Prisma.sql`AND ${permissionStatus} = ${query.status}` : Prisma.empty}
      ${cursor ? Prisma.sql`AND (p.updated_at, p.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
    ORDER BY p.updated_at DESC, p.id DESC LIMIT ${limit + 1}`));
  return page(rows, limit, serializeCallPermission);
}
