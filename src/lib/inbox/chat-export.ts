// Chat export v2 (v3.0-f, behind CHAT_EXPORT_V2_ENABLED): one chat as CSV, Excel or plain text, for a range of days.
//
// Two paths share the reads below. Up to CHAT_EXPORT_SYNC_MESSAGES messages without attachments download at once
// (exportConversationV2). Anything larger, with attachments, or with a link by email is a chat_exports row and an
// 'inbox.chat_export' job (requestChatExport; built by src/lib/jobs/chat-export.ts), and only the member who asked can
// download the file, signed in, for CHAT_EXPORT_LINK_HOURS (openChatExportDownload).
//
// Every read runs in the member's own tenant transaction, on the web and in the worker, so agent visibility, number
// access, messages hidden from the team and phone masking apply as in the chat itself. A download checks all of that
// again, live, and refuses a file that holds more than the member may see now. Agent and above. Requests, exports and
// downloads are audited with ids, days and counts only; nothing from a chat is logged.
import { Prisma } from '@prisma/client';

import { addDays, localDay, localMidnight, workspaceTimezone } from '@/lib/analytics/range';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { storageConfigured } from '@/lib/storage/server';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import {
  callLine, chatExportContentType, chatExportFileName, chatTitle, linesToCsv, linesToText, linesToXlsx, mergeLines, messageLine, rangeLabel,
  truncatedNote, type ExportCallRow,
} from './chat-export-format';
import { isChatExportFormat, type ChatExportFormat } from './chat-export-switch';
import { assertOwnChatExportKey } from './chat-export-storage';
import { EXPORT_MESSAGE_LIMIT, type ExportMessageRow } from './conversation-actions';
import { messageDeleteEnabled } from './deleted-message';
import { hideMessagesEnabled } from './hidden-message';
import { visibilityRestricted } from './inbox-scope';
import { maskPhonesInText } from './masking';
import { loadPhoneMask, type PhoneMaskContext } from './masking-apply';
import { conversationVisible } from './visibility-sql';

export const CHAT_EXPORT_JOB = 'inbox.chat_export';
export const CHAT_EXPORT_SWEEP_JOB = 'inbox.chat_export_sweep';
/** Most messages a direct download holds; a longer chat is prepared by the worker. */
export const CHAT_EXPORT_SYNC_MESSAGES = EXPORT_MESSAGE_LIMIT;
/** Most messages (newest kept) and calls one prepared file holds. */
export const CHAT_EXPORT_MAX_MESSAGES = 100_000;
export const CHAT_EXPORT_MAX_CALLS = 5_000;
export const CHAT_EXPORT_MAX_MEDIA_FILES = 500;
export const CHAT_EXPORT_MAX_MEDIA_BYTES = 250 * 1024 * 1024;
export const CHAT_EXPORT_LINK_HOURS = 24;
/** Exports one member may have waiting at the same time. */
export const CHAT_EXPORT_MAX_PENDING = 3;
export const CHAT_EXPORT_PAGE = 2_000;
const LIST_LIMIT = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const STATUS = {
  not_found: 404, invalid_request: 400, too_large: 409, too_many_pending: 429, storage_not_configured: 503,
  email_unavailable: 400, not_ready: 409, not_available: 409,
} as const;
export type ChatExportErrorCode = keyof typeof STATUS;

/** `code` reaches the browser with `status`; the screen has the words. */
export class ChatExportError extends Error {
  readonly status: number;
  constructor(readonly code: ChatExportErrorCode) {
    super(code);
    this.name = 'ChatExportError';
    this.status = STATUS[code];
  }
}

// ------------------------------------------------------------------ the range

export interface ChatExportRange {
  /** Local days, both included; null is open. */
  fromDay: string | null;
  toDay: string | null;
  start: Date | null;
  /** Exclusive. */
  end: Date | null;
}

/** The instants a pair of local days covers. */
export function chatExportRange(fromDay: string | null, toDay: string | null, timezone: string): ChatExportRange {
  return {
    fromDay, toDay,
    start: fromDay ? localMidnight(fromDay, timezone) : null,
    end: toDay ? localMidnight(addDays(toDay, 1), timezone) : null,
  };
}

/** Days as asked for: each may be left out (the whole chat). Throws invalid_request. */
export function parseChatExportRange(input: { from?: unknown; to?: unknown }, timezone: string, now: Date = new Date()): ChatExportRange {
  const latest = addDays(localDay(now, timezone), 1);
  const day = (value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return null;
    // addDays(value, 0) differs for a day that does not exist (31 February).
    if (typeof value !== 'string' || !DAY.test(value) || value < '2000-01-01' || value > latest || addDays(value, 0) !== value)
      throw new ChatExportError('invalid_request');
    return value;
  };
  const from = day(input.from), to = day(input.to);
  if (from && to && from > to) throw new ChatExportError('invalid_request');
  return chatExportRange(from, to, timezone);
}

// ------------------------------------------------------------------ shared reads

export interface OpenChat {
  /** The contact's name, masked for a masked member. */
  name: string | null;
  mask: boolean;
  /** Messages hidden from the team are left out for this member. */
  hiddenFiltered: boolean;
  timeZone: string;
}

/** The chat as this member may see it now, or not_found: another workspace's, unknown and not visible look the same. */
export async function openChatForExport(tx: TenantTransaction, context: PhoneMaskContext, conversationId: string): Promise<OpenChat> {
  if (!UUID.test(conversationId)) throw new ChatExportError('not_found');
  const found = await tx.$queryRaw<{ name: string | null }[]>`
    SELECT ct.name FROM conversations
    LEFT JOIN contacts ct ON ct.account_id=conversations.account_id AND ct.id=conversations.contact_id
    WHERE conversations.id=${conversationId}::uuid AND conversations.account_id=${context.accountId}::uuid
      AND ${conversationVisible('conversations')}`;
  if (!found[0]) throw new ChatExportError('not_found');
  const mask = await loadPhoneMask(tx, context);
  return {
    name: mask ? maskPhonesInText(found[0].name) ?? null : found[0].name,
    mask,
    hiddenFiltered: hideMessagesEnabled() && visibilityRestricted(context.role),
    timeZone: await workspaceTimezone(tx, context.accountId),
  };
}

/** A message's place in the chat; `at` is the database's own text, to the microsecond. */
export interface ExportCursor { at: string; id: string }
export interface ExportWindow {
  start: Date | null;
  end: Date | null;
  hiddenFiltered: boolean;
  /** Begin at this message (included): older ones were left out. */
  first?: ExportCursor | null;
}
export interface ExportMessage extends ExportMessageRow { id: string; cursor_at: string }

const between = (column: Prisma.Sql, start: Date | null, end: Date | null) => Prisma.sql`
  ${start ? Prisma.sql`AND ${column} >= ${start.toISOString()}::timestamptz` : Prisma.empty}
  ${end ? Prisma.sql`AND ${column} < ${end.toISOString()}::timestamptz` : Prisma.empty}`;

function inWindow(accountId: string, conversationId: string, w: ExportWindow): Prisma.Sql {
  return Prisma.sql`m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid
    ${w.hiddenFiltered ? Prisma.sql`AND m.hidden_at IS NULL` : Prisma.empty}
    ${between(Prisma.sql`m.created_at`, w.start, w.end)}
    ${w.first ? Prisma.sql`AND (m.created_at, m.id) >= (${w.first.at}::timestamptz, ${w.first.id}::uuid)` : Prisma.empty}`;
}

/** Up to `limit` messages, oldest first, from after `after`. */
export function readExportMessages(tx: TenantTransaction, accountId: string, conversationId: string, w: ExportWindow,
  page: { after?: ExportCursor | null; limit: number }): Promise<ExportMessage[]> {
  return tx.$queryRaw<ExportMessage[]>`
    SELECT m.id::text AS id, m.created_at::text AS cursor_at, m.created_at, m.sender_type, p.full_name AS sender_name, m.content_type,
      m.content_text, m.media_url, m.status, m.deleted_by_customer_at, m.deleted_in_phone_app_at
    FROM messages m
    LEFT JOIN profiles p ON p.user_id=m.sender_id AND p.account_id=m.account_id
    WHERE ${inWindow(accountId, conversationId, w)}
      ${page.after ? Prisma.sql`AND (m.created_at, m.id) > (${page.after.at}::timestamptz, ${page.after.id}::uuid)` : Prisma.empty}
    ORDER BY m.created_at, m.id LIMIT ${page.limit}`;
}

/** How many messages the window holds, counting no further than `cap` + 1. */
export async function countExportMessages(tx: TenantTransaction, accountId: string, conversationId: string, w: ExportWindow, cap: number): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (SELECT 1 FROM messages m WHERE ${inWindow(accountId, conversationId, w)} LIMIT ${cap + 1}) capped`;
  return rows[0]?.n ?? 0;
}

/** The oldest of the newest `keep` messages. */
export async function newestWindowStart(tx: TenantTransaction, accountId: string, conversationId: string, w: ExportWindow, keep: number): Promise<ExportCursor | null> {
  const rows = await tx.$queryRaw<ExportCursor[]>`
    SELECT m.created_at::text AS at, m.id::text AS id FROM messages m WHERE ${inWindow(accountId, conversationId, w)}
    ORDER BY m.created_at DESC, m.id DESC OFFSET ${keep - 1} LIMIT 1`;
  return rows[0] ?? null;
}

/** Whether the file needs the Deleted column (the rule of conversationCsv). */
export async function exportShowsDeleted(tx: TenantTransaction, accountId: string, conversationId: string, w: ExportWindow): Promise<boolean> {
  if (messageDeleteEnabled()) return true;
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages m WHERE ${inWindow(accountId, conversationId, w)}
    AND (m.deleted_by_customer_at IS NOT NULL OR m.deleted_in_phone_app_at IS NOT NULL) LIMIT 1`;
  return rows.length > 0;
}

/** The chat's calls, oldest first (the newest CHAT_EXPORT_MAX_CALLS of them); none while calling is switched off. */
export async function readExportCalls(tx: TenantTransaction, accountId: string, conversationId: string,
  range: { start: Date | null; end: Date | null; firstAt?: string | null }): Promise<ExportCallRow[]> {
  if (!callingEnabled()) return [];
  const rows = await tx.$queryRaw<ExportCallRow[]>`
    SELECT c.started_at, c.direction, c.status, c.duration_seconds, c.outside_hours,
      (SELECT p.full_name FROM profiles p WHERE p.user_id=c.answered_by LIMIT 1) AS answered_by_name
    FROM whatsapp_calls c
    WHERE c.account_id=${accountId}::uuid AND c.conversation_id=${conversationId}::uuid
      ${between(Prisma.sql`c.started_at`, range.start, range.end)}
      ${range.firstAt ? Prisma.sql`AND c.started_at >= ${range.firstAt}::timestamptz` : Prisma.empty}
    ORDER BY c.started_at DESC, c.id DESC LIMIT ${CHAT_EXPORT_MAX_CALLS}`;
  return rows.reverse();
}

// ------------------------------------------------------------------ requests (web)

export interface ChatExportActor {
  accountId: string;
  userId: string;
  role: AccountRole;
}

const audit = (tx: TenantTransaction, actor: { accountId: string; userId?: string }, action: string, resourceId: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId ?? null}::uuid,${action},${resourceId},${JSON.stringify(metadata)}::jsonb)`;

/**
 * The chat as one file, at once. More than CHAT_EXPORT_SYNC_MESSAGES messages in the range is too_large, for the worker
 * to prepare; without file storage it cannot, so the newest ones are sent and the file says so.
 */
export async function exportConversationV2(tx: TenantTransaction, context: PhoneMaskContext, conversationId: string,
  input: { format: unknown; from?: unknown; to?: unknown }): Promise<{ bytes: Uint8Array; fileName: string; contentType: string }> {
  if (!isChatExportFormat(input.format)) throw new ChatExportError('invalid_request');
  const format = input.format;
  const { accountId } = context;
  const chat = await openChatForExport(tx, context, conversationId);
  const range = parseChatExportRange(input, chat.timeZone);
  const window: ExportWindow = { start: range.start, end: range.end, hiddenFiltered: chat.hiddenFiltered };
  const truncated = await countExportMessages(tx, accountId, conversationId, window, CHAT_EXPORT_SYNC_MESSAGES) > CHAT_EXPORT_SYNC_MESSAGES;
  if (truncated) {
    if (storageConfigured()) throw new ChatExportError('too_large');
    window.first = await newestWindowStart(tx, accountId, conversationId, window, CHAT_EXPORT_SYNC_MESSAGES);
  }
  const messages = await readExportMessages(tx, accountId, conversationId, window, { limit: CHAT_EXPORT_SYNC_MESSAGES });
  const calls = await readExportCalls(tx, accountId, conversationId, { ...range, firstAt: window.first?.at });
  const lines = mergeLines(messages.map((row) => messageLine(row, { mask: chat.mask })), calls.map(callLine));
  const options = { timeZone: chat.timeZone, showDeleted: messageDeleteEnabled() || lines.some((line) => line.deleted !== ''),
    truncatedNote: truncated ? truncatedNote(CHAT_EXPORT_SYNC_MESSAGES) : undefined };
  const bytes = format === 'xlsx' ? await linesToXlsx(lines, options)
    : new TextEncoder().encode(format === 'csv' ? linesToCsv(lines, options)
      : linesToText(lines, { title: chatTitle(chat.name), rangeLabel: rangeLabel(range.fromDay, range.toDay), timeZone: chat.timeZone, truncatedNote: options.truncatedNote }));
  await audit(tx, context, 'conversation.exported', conversationId,
    { format, from: range.fromDay, to: range.toDay, messages: messages.length, calls: calls.length, masked: chat.mask });
  return { bytes, fileName: chatExportFileName(chat.name, format), contentType: chatExportContentType(format) };
}

export type ChatExportStatus = 'queued' | 'running' | 'ready' | 'failed' | 'expired';

export interface ChatExport {
  id: string;
  conversationId: string;
  format: ChatExportFormat;
  from: string | null;
  to: string | null;
  media: boolean;
  email: boolean;
  status: ChatExportStatus;
  messageCount: number | null;
  mediaCount: number | null;
  mediaSkipped: number | null;
  truncated: boolean;
  byteSize: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

interface ExportRow {
  id: string; conversation_id: string; format: ChatExportFormat; range_from: string | null; range_to: string | null;
  include_media: boolean; email_requested: boolean; status: ChatExportStatus; message_count: number | null; media_count: number | null;
  media_skipped: number | null; truncated: boolean; byte_size: bigint | null; error: string | null;
  created_at: Date; finished_at: Date | null; expires_at: Date | null;
}

// A file past its time shows as expired before the sweep has removed it.
const COLUMNS = Prisma.raw(`e.id::text AS id, e.conversation_id::text AS conversation_id, e.format,
  to_char(e.range_from,'YYYY-MM-DD') AS range_from, to_char(e.range_to,'YYYY-MM-DD') AS range_to, e.include_media, e.email_requested,
  CASE WHEN e.status='ready' AND e.expires_at <= now() THEN 'expired' ELSE e.status END AS status,
  e.message_count, e.media_count, e.media_skipped, e.truncated, e.byte_size, e.error, e.created_at, e.finished_at, e.expires_at`);

const toExport = (row: ExportRow): ChatExport => ({
  id: row.id, conversationId: row.conversation_id, format: row.format, from: row.range_from, to: row.range_to,
  media: row.include_media, email: row.email_requested, status: row.status, messageCount: row.message_count,
  mediaCount: row.media_count, mediaSkipped: row.media_skipped, truncated: row.truncated,
  byteSize: row.byte_size === null ? null : Number(row.byte_size), error: row.error,
  createdAt: row.created_at.toISOString(), finishedAt: row.finished_at?.toISOString() ?? null, expiresAt: row.expires_at?.toISOString() ?? null,
});

/** What the "it is ready" email needs; null when this server cannot send one. */
export function chatExportMail(env: Record<string, string | undefined> = process.env): { sender: string; origin: string } | null {
  const sender = env.AUTH_EMAIL_FROM, origin = env.APP_URL || env.NEXT_PUBLIC_APP_URL;
  return env.SMTP_URL && sender && origin ? { sender, origin } : null;
}

/** Records a request and queues its job in one transaction, so nothing is acknowledged that is not queued. */
export async function requestChatExport(actor: ChatExportActor, conversationId: string,
  input: { format?: unknown; from?: unknown; to?: unknown; media?: unknown; email?: unknown }): Promise<ChatExport> {
  if (!hasMinRole(actor.role, 'agent')) throw new ChatExportError('not_found');
  const { format, media = false, email = false } = input;
  if (!isChatExportFormat(format) || typeof media !== 'boolean' || typeof email !== 'boolean') throw new ChatExportError('invalid_request');
  if (!storageConfigured()) throw new ChatExportError('storage_not_configured');
  if (email && !chatExportMail()) throw new ChatExportError('email_unavailable');
  return withTenant(actor, async (tx) => {
    const chat = await openChatForExport(tx, actor, conversationId);
    const range = parseChatExportRange(input, chat.timeZone);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`chat-exports:${actor.accountId}:${actor.userId}`}, 0))`;
    const pending = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM chat_exports
      WHERE account_id=${actor.accountId}::uuid AND requested_by=${actor.userId}::uuid AND status IN ('queued','running')`;
    if ((pending[0]?.n ?? 0) >= CHAT_EXPORT_MAX_PENDING) throw new ChatExportError('too_many_pending');
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO chat_exports(account_id,conversation_id,requested_by,format,range_from,range_to,timezone,include_media,email_requested)
      VALUES(${actor.accountId}::uuid,${conversationId}::uuid,${actor.userId}::uuid,${format},${range.fromDay}::date,${range.toDay}::date,
        ${chat.timeZone},${media},${email}) RETURNING id::text AS id`;
    const id = inserted[0].id;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${CHAT_EXPORT_JOB},${actor.accountId}::uuid,${JSON.stringify({ exportId: id })}::jsonb,${`chat-export:${id}`},3)`;
    await audit(tx, actor, 'conversation.export_requested', id, { conversationId, format, from: range.fromDay, to: range.toDay, media, email });
    const rows = await tx.$queryRaw<ExportRow[]>`SELECT ${COLUMNS} FROM chat_exports e WHERE e.account_id=${actor.accountId}::uuid AND e.id=${id}::uuid`;
    return toExport(rows[0]);
  });
}

/** The member's own latest exports, newest first, of one chat or of all. */
export async function listChatExports(actor: ChatExportActor, conversationId?: string | null): Promise<ChatExport[]> {
  if (conversationId && !UUID.test(conversationId)) throw new ChatExportError('invalid_request');
  const rows = await withTenant(actor, (tx) => tx.$queryRaw<ExportRow[]>`SELECT ${COLUMNS} FROM chat_exports e
    WHERE e.account_id=${actor.accountId}::uuid AND e.requested_by=${actor.userId}::uuid
      ${conversationId ? Prisma.sql`AND e.conversation_id=${conversationId}::uuid` : Prisma.empty}
    ORDER BY e.created_at DESC, e.id LIMIT ${LIST_LIMIT}`);
  return rows.map(toExport);
}

/**
 * Authorises one download and audits it in the same transaction: the member who asked, the file still alive, the chat
 * still visible to them, and the file holding no more than they may see now (masking, a lower role or a message hidden
 * from the team since it was asked for means asking again). Returns the private object key; the caller streams the file.
 */
export async function openChatExportDownload(actor: ChatExportActor, exportId: string): Promise<{ objectKey: string; fileName: string; contentType: string }> {
  if (!hasMinRole(actor.role, 'agent') || !UUID.test(exportId)) throw new ChatExportError('not_found');
  return withTenant(actor, async (tx) => {
    const rows = await tx.$queryRaw<{ conversation_id: string; format: ChatExportFormat; status: string; object_key: string | null; live: boolean;
      masked: boolean | null; includes_hidden: boolean | null; include_media: boolean; message_count: number | null }[]>`
      SELECT conversation_id::text AS conversation_id, format, status, object_key, COALESCE(expires_at > now(), false) AS live,
        masked, includes_hidden, include_media, message_count FROM chat_exports
      WHERE account_id=${actor.accountId}::uuid AND id=${exportId}::uuid AND requested_by=${actor.userId}::uuid`;
    const row = rows[0];
    if (!row) throw new ChatExportError('not_found');
    if (row.status !== 'ready' || !row.object_key || !row.live) throw new ChatExportError('not_ready');
    const chat = await openChatForExport(tx, actor, row.conversation_id);
    if ((chat.mask && row.masked !== true) || (chat.hiddenFiltered && row.includes_hidden !== false)) throw new ChatExportError('not_available');
    if (chat.hiddenFiltered) {
      // Since the request, not since the file was finished: a message can be hidden after the build has read it.
      const hidden = await tx.$queryRaw<unknown[]>`SELECT 1 FROM messages m
        JOIN chat_exports e ON e.account_id=m.account_id AND e.conversation_id=m.conversation_id
        WHERE e.account_id=${actor.accountId}::uuid AND e.id=${exportId}::uuid AND m.hidden_at >= e.created_at LIMIT 1`;
      if (hidden.length) throw new ChatExportError('not_available');
    }
    const extension = assertOwnChatExportKey(actor.accountId, row.object_key);
    await audit(tx, actor, 'conversation.export_downloaded', exportId,
      { conversationId: row.conversation_id, format: row.format, media: row.include_media, messages: row.message_count ?? 0 });
    return { objectKey: row.object_key, fileName: chatExportFileName(chat.name, row.format, extension === 'zip'), contentType: chatExportContentType(extension) };
  });
}
