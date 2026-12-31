// The message log (v1.3-n, behind MESSAGE_LOG_ENABLED): every outgoing message of the workspace, newest
// first, whoever sent it (campaign, AI, automation, API, teammate, phone app).
//
// One fixed query over `messages` serves the page and the export. It runs in the caller's tenant
// transaction (RLS) with explicit account_id filters too. An agent or viewer gets exactly the messages of
// the chats they may open (conversationVisibleSql); a masked member gets masked numbers. Message text is
// read only for an export an admin asked to include it in. Never returned: Meta's message id or error text.
// Campaign sends Meta refused before a message existed are only in the campaign's own report.

import { Prisma } from '@prisma/client';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';

import { AnalyticsInputError } from '@/lib/analytics/queries';
import { csvCell } from '@/lib/audience/csv-cell';
import type { TenantTransaction } from '@/lib/db/tenant';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { toZonedIso } from '@/lib/time/workspace-time';
import { failureReasonFor, type FailureReasonId, type FailureRetry } from '@/lib/whatsapp/failure-reasons';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import {
  MESSAGE_LOG_MAX_CONTACTS, MESSAGE_LOG_PAGE_BUDGET_MS, MESSAGE_LOG_PAGE_MAX, MESSAGE_LOG_PAGE_SIZE, MESSAGE_LOG_SCAN_ROWS, MESSAGE_LOG_SOURCES, MESSAGE_LOG_STATUSES,
  type MessageLogSource, type MessageLogStatus,
} from './message-log-config';

/**
 * Where message `m` came from; the first match wins. A campaign marks its messages with broadcast_id, the
 * public API with sent_via (messages sent through the API while the log was off have no marker and are 'system',
 * as are appointment, payment and call notices).
 */
export const MESSAGE_SOURCE_SQL = `CASE
    WHEN m.interactive_payload->>'broadcast_id' IS NOT NULL THEN 'campaign'
    WHEN m.ai_generated THEN 'ai'
    WHEN m.coexistence_origin IS NOT NULL OR m.interactive_payload->'ig'->>'external_echo' = 'true'
      OR m.interactive_payload->'messenger'->>'external_echo' = 'true' THEN 'phone_app'
    WHEN m.interactive_payload->>'sent_via' = 'api' THEN 'api'
    WHEN m.sender_type = 'bot' THEN 'automation'
    WHEN m.sender_type = 'agent' AND m.sender_id IS NOT NULL THEN 'team'
    ELSE 'system' END`;

export interface MessageLogCursor { at: string; id: string }

export interface MessageLogFilter {
  from: Date;
  /** Exclusive. */
  to: Date;
  channel: 'whatsapp' | 'instagram' | null;
  whatsappConfigId: string | null;
  source: MessageLogSource | null;
  status: MessageLogStatus | null;
  /** The contacts an exact phone search found; null without a search. An empty list matches nothing. */
  contactIds: string[] | null;
  cursor: MessageLogCursor | null;
  limit: number;
}

export interface MessageLogItem {
  id: string;
  at: string;
  conversation_id: string;
  channel: string;
  contact: { id: string; name: string | null; phone: string | null };
  number: { id: string; label: string } | null;
  source: MessageLogSource;
  /** The teammate who sent it, for source 'team'. */
  sender_name: string | null;
  type: string;
  template_name: string | null;
  campaign: { id: string; name: string | null } | null;
  status: MessageLogStatus;
  failure: { code: number | null; reason: FailureReasonId; retry: FailureRetry } | null;
  /** Meta's price category and whether Meta charged for it, once Meta reported them. */
  pricing: { category: string; billable: boolean | null } | null;
}

export interface MessageLogRow {
  id: string; created_at: Date; cursor_at: string; conversation_id: string; channel: string;
  contact_id: string; contact_name: string | null; contact_phone: string | null;
  number_id: string | null; number_label: string | null; ig_id: string | null; ig_username: string | null;
  source: MessageLogSource; sender_name: string | null; content_type: string; template_name: string | null;
  campaign_id: string | null; campaign_name: string | null; status: MessageLogStatus; error_code: number | null;
  pricing_category: string | null; pricing_billable: boolean | null;
  /** Only when read with withText. */
  content_text?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A cursor's time is always the UTC microsecond text the query builds. */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const PHONE = /^\+?[\d\s().-]{1,32}$/;

export const encodeMessageLogCursor = (cursor: MessageLogCursor): string =>
  Buffer.from(JSON.stringify([cursor.at, cursor.id])).toString('base64url');

export function decodeMessageLogCursor(value: string | null): MessageLogCursor | null {
  if (!value) return null;
  let parsed: unknown = null;
  try {
    if (/^[\w-]{1,200}$/.test(value)) parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    // Refused below.
  }
  if (Array.isArray(parsed) && parsed.length === 2) {
    const [at, id] = parsed as unknown[];
    if (typeof at === 'string' && typeof id === 'string' && UUID.test(id) && CURSOR_TIME.test(at)) {
      // Refuses a day that does not exist (31 February), which PostgreSQL would reject.
      const instant = new Date(at);
      if (!Number.isNaN(instant.getTime()) && instant.toISOString().slice(0, 19) === at.slice(0, 19)) return { at, id };
    }
  }
  throw new AnalyticsInputError('Invalid cursor');
}

export interface MessageLogQuery {
  source: MessageLogSource | null;
  status: MessageLogStatus | null;
  phone: string | null;
  cursor: MessageLogCursor | null;
  limit: number;
}

/** The log's own filters of a request. Throws AnalyticsInputError (400) on anything unknown. */
export function parseMessageLogQuery(params: URLSearchParams): MessageLogQuery {
  const oneOf = <T extends string>(key: string, values: readonly T[]): T | null => {
    const value = params.get(key);
    if (!value) return null;
    if (!(values as readonly string[]).includes(value)) throw new AnalyticsInputError(`Invalid ${key}`);
    return value as T;
  };
  const phone = params.get('phone')?.trim() || null;
  if (phone && (!PHONE.test(phone) || !/\d/.test(phone))) throw new AnalyticsInputError('Invalid phone');
  const rawLimit = params.get('limit');
  const limit = rawLimit ? Number(/^\d{1,3}$/.test(rawLimit) ? rawLimit : Number.NaN) : MESSAGE_LOG_PAGE_SIZE;
  if (!(limit >= 1 && limit <= MESSAGE_LOG_PAGE_MAX)) throw new AnalyticsInputError('Invalid limit');
  return {
    source: oneOf('source', MESSAGE_LOG_SOURCES), status: oneOf('status', MESSAGE_LOG_STATUSES), phone,
    cursor: decodeMessageLogCursor(params.get('cursor')), limit,
  };
}

/** The contacts of exactly this number (with or without a trunk zero); empty when nobody has it. */
export async function resolvePhoneContactIds(tx: TenantTransaction, accountId: string, phone: string): Promise<string[]> {
  const variants = phoneVariants(normalizePhone(phone));
  if (!variants.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text AS id FROM contacts
    WHERE account_id = ${accountId}::uuid AND phone_normalized = ANY(${variants}::text[])
    ORDER BY id LIMIT ${MESSAGE_LOG_MAX_CONTACTS}`);
  return rows.map((row) => row.id);
}

/** A message's time as the cursor carries it: UTC, to the microsecond. */
const CURSOR_AT_SQL = Prisma.raw(`to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

export interface MessageLogChunk {
  /** At most filter.limit rows, newest first. */
  rows: MessageLogRow[];
  /** Where to read on; null when the range is read to its end. */
  next: MessageLogCursor | null;
  /** Another matching row certainly follows. False with a `next` means: not known yet, read on. */
  more: boolean;
}

/**
 * One keyset step, newest first. It reads at most scanRows outgoing messages of the workspace (or of the
 * searched customers' chats) and applies every other filter, and who may see the chat, to those. With
 * fewer matches than asked for and messages left, `next` is the last message read, so the caller goes on
 * from there. JIT is off for the transaction: compiling costs more than the query.
 */
export async function messageLogRows(tx: TenantTransaction, accountId: string, f: MessageLogFilter,
  opts: { withText: boolean; scanRows?: number }): Promise<MessageLogChunk> {
  if (f.contactIds && !f.contactIds.length) return { rows: [], next: null, more: false };
  await tx.$queryRaw(Prisma.sql`SELECT set_config('jit', 'off', true)`);
  const acc = Prisma.sql`${accountId}::uuid`;
  const source = Prisma.raw(MESSAGE_SOURCE_SQL);
  // A legacy WhatsApp chat without a number belongs to the default number, as in the other reports.
  const numberId = Prisma.sql`COALESCE(c.whatsapp_config_id,
    CASE WHEN COALESCE(c.channel, 'whatsapp') = 'whatsapp' THEN (SELECT id FROM dn) END)`;
  // One row more than asked for tells whether another follows.
  const take = f.limit + 1;
  const scan = Math.max(opts.scanRows ?? MESSAGE_LOG_SCAN_ROWS, take);
  const range = [
    Prisma.sql`m.account_id = ${acc}`,
    Prisma.sql`m.sender_type <> 'customer'`,
    Prisma.sql`m.created_at >= ${f.from.toISOString()}::timestamptz`,
    Prisma.sql`m.created_at < ${f.to.toISOString()}::timestamptz`,
  ];
  // A customer's messages are read through their chats (messages_conversation_time_idx).
  if (f.contactIds) range.push(Prisma.sql`m.conversation_id = ANY(ARRAY(SELECT s.id FROM conversations s
    WHERE s.account_id = ${acc} AND s.contact_id = ANY(${f.contactIds}::uuid[])))`);
  if (f.cursor) range.push(Prisma.sql`(m.created_at, m.id) < (${f.cursor.at}::timestamptz, ${f.cursor.id}::uuid)`);
  const scanned = Prisma.sql`FROM messages m WHERE ${Prisma.join(range, ' AND ')} ORDER BY m.created_at DESC, m.id DESC`;
  const where = [Prisma.raw(conversationVisibleSql('c'))];
  if (f.channel) where.push(Prisma.sql`COALESCE(c.channel, 'whatsapp') = ${f.channel}`);
  if (f.whatsappConfigId) where.push(Prisma.sql`COALESCE(c.channel, 'whatsapp') = 'whatsapp' AND ${numberId} = ${f.whatsappConfigId}::uuid`);
  if (f.source) where.push(Prisma.sql`(${source}) = ${f.source}`);
  if (f.status) where.push(Prisma.sql`m.status = ${f.status}`);
  // `page` stops at its limit, so a full page reads only its own messages. `tail`, the last message of the
  // window, is looked up in the same snapshot and only when the page is not full.
  const found = await tx.$queryRaw<(Omit<MessageLogRow, 'id'> & { id: string | null; scan_at: string | null; scan_id: string | null })[]>(Prisma.sql`
    WITH dn AS (
      SELECT CASE WHEN bool_or(w.is_default) OR count(*)=1 THEN (array_agg(w.id ORDER BY w.is_default DESC, w.created_at))[1] END AS id
      FROM whatsapp_config w WHERE w.account_id=${acc}),
    page AS MATERIALIZED (SELECT m.id::text AS id, m.created_at,
      ${CURSOR_AT_SQL} AS cursor_at,
      m.conversation_id::text AS conversation_id, COALESCE(c.channel, 'whatsapp') AS channel,
      ct.id::text AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone,
      w.id::text AS number_id, COALESCE(NULLIF(w.display_name, ''), w.display_phone_number, w.phone_number_id) AS number_label,
      ia.id::text AS ig_id, ia.username AS ig_username,
      ${source} AS source,
      (SELECT p.full_name FROM profiles p WHERE p.user_id = m.sender_id LIMIT 1) AS sender_name,
      m.content_type, m.template_name,
      m.interactive_payload->>'broadcast_id' AS campaign_id, m.interactive_payload->>'broadcast_name' AS campaign_name,
      m.status, m.error_code, m.pricing_category, m.pricing_billable
      ${opts.withText ? (hideMessagesEnabled() ? Prisma.sql`, CASE WHEN m.hidden_at IS NULL THEN m.content_text END AS content_text` : Prisma.sql`, m.content_text`) : Prisma.empty}
    FROM (SELECT m.* ${scanned} LIMIT ${scan}) m
    JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
    JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    LEFT JOIN whatsapp_config w ON w.account_id = c.account_id AND w.id = ${numberId}
    LEFT JOIN instagram_accounts ia ON ia.account_id = c.account_id AND ia.id = c.instagram_account_id
    WHERE ${Prisma.join(where, ' AND ')}
    ORDER BY m.created_at DESC, m.id DESC LIMIT ${take})
    SELECT page.*, tail.scan_at, tail.scan_id
    FROM (SELECT 1) one LEFT JOIN page ON true
    LEFT JOIN LATERAL (SELECT ${CURSOR_AT_SQL} AS scan_at, m.id::text AS scan_id
      FROM (SELECT m.id, m.created_at ${scanned} OFFSET ${scan - 1} LIMIT 1) m
      WHERE (SELECT count(*) FROM page) < ${take}) tail ON true
    ORDER BY page.created_at DESC, page.id::uuid DESC`);
  const matches = found.filter((row): row is typeof row & { id: string } => row.id !== null);
  const rows: MessageLogRow[] = matches.slice(0, f.limit);
  if (matches.length > f.limit) {
    const last = rows[rows.length - 1];
    return { rows, next: last ? { at: last.cursor_at, id: last.id } : f.cursor, more: true };
  }
  const tail = found[0];
  return { rows, next: tail?.scan_at && tail.scan_id ? { at: tail.scan_at, id: tail.scan_id } : null, more: false };
}

function failureOf(row: MessageLogRow): MessageLogItem['failure'] {
  if (row.status !== 'failed' && row.status !== 'unknown') return null;
  // The catalogue is WhatsApp's: another channel's code means something else and is not shown.
  const code = row.status === 'failed' && row.channel === 'whatsapp' ? row.error_code : null;
  const reason = failureReasonFor(code, { uncertain: row.status === 'unknown' });
  return { code, reason: reason.id, retry: reason.retry };
}

export function toMessageLogItem(row: MessageLogRow, mask: boolean): MessageLogItem {
  return {
    id: row.id, at: row.created_at.toISOString(), conversation_id: row.conversation_id, channel: row.channel,
    contact: {
      id: row.contact_id,
      name: row.contact_name?.trim() || null,
      phone: row.contact_phone ? (mask ? String(maskContactIdentifier(row.contact_phone)) : row.contact_phone) : null,
    },
    number: row.number_id ? { id: row.number_id, label: row.number_label ?? '' }
      : row.ig_id ? { id: row.ig_id, label: row.ig_username ? `@${row.ig_username}` : '' } : null,
    source: row.source,
    sender_name: row.source === 'team' ? row.sender_name?.trim() || null : null,
    type: row.content_type, template_name: row.template_name,
    campaign: row.campaign_id ? { id: row.campaign_id, name: row.campaign_name?.trim() || null } : null,
    status: row.status, failure: failureOf(row),
    pricing: row.pricing_category ? { category: row.pricing_category, billable: row.pricing_billable } : null,
  };
}

/**
 * One page for the screen; `masked` is the member's live masking (loadPhoneMask). Reads on until the page
 * is full, the range ends or the time budget is used: the page may then hold few or no rows and still
 * have a next_cursor.
 */
export async function listMessageLog(tx: TenantTransaction, ctx: { accountId: string; masked: boolean },
  filter: MessageLogFilter, opts: { scanRows?: number; budgetMs?: number } = {}): Promise<{ messages: MessageLogItem[]; next_cursor: string | null }> {
  const deadline = Date.now() + (opts.budgetMs ?? MESSAGE_LOG_PAGE_BUDGET_MS);
  const page: MessageLogRow[] = [];
  let cursor = filter.cursor;
  let chunk: MessageLogChunk;
  do {
    chunk = await messageLogRows(tx, ctx.accountId, { ...filter, cursor, limit: filter.limit - page.length }, { withText: false, scanRows: opts.scanRows });
    page.push(...chunk.rows);
    cursor = chunk.next;
  } while (cursor && !chunk.more && Date.now() < deadline);
  return {
    messages: page.map((row) => toMessageLogItem(row, ctx.masked)),
    next_cursor: cursor ? encodeMessageLogCursor(cursor) : null,
  };
}

const CSV_HEADER = ['Time', 'Customer', 'Phone', 'Channel', 'Number', 'Source', 'Sent by', 'Campaign', 'Type', 'Template',
  'Status', 'Failure reason', 'Meta code', 'Price category', 'Charged', 'Message ID'];

const csvLine = (cells: unknown[]): string => `${cells.map(csvCell).join(',')}\r\n`;

/** The header line; the text column exists only when the export includes message text. */
export const messageLogCsvHeader = (withText: boolean): string => csvLine(withText ? [...CSV_HEADER, 'Text'] : CSV_HEADER);

/** One CSV line (every cell quoted and formula-safe, CRLF), times in the workspace zone, machine ids for lists. */
export function messageLogCsvLine(item: MessageLogItem, text: string | null | undefined, timeZone: string): string {
  const cells = [
    toZonedIso(item.at, timeZone), item.contact.name ?? '', item.contact.phone ?? '', item.channel, item.number?.label ?? '',
    item.source, item.sender_name ?? '', item.campaign?.name ?? '', item.type, item.template_name ?? '', item.status,
    item.failure?.reason ?? '', item.failure?.code ?? '', item.pricing?.category ?? '',
    item.pricing?.billable == null ? '' : item.pricing.billable ? 'yes' : 'no', item.id,
  ];
  return csvLine(text === undefined ? cells : [...cells, text ?? '']);
}
