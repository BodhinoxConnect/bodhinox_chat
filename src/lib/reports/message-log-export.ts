// The worker's half of the message log export (v1.3-n): writes the CSV of one report_runs row of kind
// 'message_log' straight into private storage. Called by runReportJob (src/lib/analytics/reports.ts),
// which owns the row's state. Reads only; nothing is sent.
//
// Read in keyset chunks, each in its own short tenant transaction, and streamed as a multipart upload, so
// neither the whole file nor a long transaction is ever held. Over the row cap or the time budget the file
// is finished as it is and marked truncated. Messages sent after the request are left out, so a retried
// job covers the same period.

import { parseRange } from '@/lib/analytics/range';
import { reportFileSink, reportObjectKey } from '@/lib/analytics/report-storage';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  MESSAGE_LOG_EXPORT_BUDGET_MS, MESSAGE_LOG_EXPORT_CHUNK, MESSAGE_LOG_EXPORT_MAX_ROWS, MESSAGE_LOG_MAX_CONTACTS,
  MESSAGE_LOG_SOURCES, MESSAGE_LOG_STATUSES, type MessageLogSource, type MessageLogStatus,
} from './message-log-config';
import { messageLogCsvHeader, messageLogCsvLine, messageLogRows, toMessageLogItem, type MessageLogCursor, type MessageLogRow } from './message-log';

const STATEMENT_TIMEOUT_MS = 25_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The filters stored in report_runs.params.log: ids and enums only, never a phone number. */
export interface MessageLogExportParams {
  channel: 'whatsapp' | 'instagram' | null;
  numberId: string | null;
  source: MessageLogSource | null;
  status: MessageLogStatus | null;
  contactIds: string[] | null;
  includeText: boolean;
}

const KEYS = ['channel', 'numberId', 'source', 'status', 'contactIds', 'includeText'];
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Strict: exactly the known keys with known values, else null (the run is then failed, not guessed at). */
export function parseMessageLogExportParams(value: unknown): MessageLogExportParams | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (Object.keys(p).length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(p, key))) return null;
  const listed = (v: unknown, values: readonly string[]) => v === null || (typeof v === 'string' && values.includes(v));
  if (!listed(p.channel, ['whatsapp', 'instagram']) || !listed(p.source, MESSAGE_LOG_SOURCES) || !listed(p.status, MESSAGE_LOG_STATUSES)
    || !(p.numberId === null || uuid(p.numberId)) || typeof p.includeText !== 'boolean'
    || !(p.contactIds === null || (Array.isArray(p.contactIds) && p.contactIds.length <= MESSAGE_LOG_MAX_CONTACTS && p.contactIds.every(uuid))))
    return null;
  return p as unknown as MessageLogExportParams;
}

export interface MessageLogExportDeps {
  sink: typeof reportFileSink;
  maxRows: number;
  chunk: number;
  budgetMs: number;
  now: () => number;
}

export async function buildMessageLogExport(accountId: string, reportId: string,
  params: { from: string; to: string; timezone: string; log: MessageLogExportParams }, runCreatedAt: Date,
  overrides: Partial<MessageLogExportDeps> = {}): Promise<{ key: string; rowCount: number; truncated: boolean; byteSize: number }> {
  const deps: MessageLogExportDeps = { sink: reportFileSink, maxRows: MESSAGE_LOG_EXPORT_MAX_ROWS, chunk: MESSAGE_LOG_EXPORT_CHUNK,
    budgetMs: MESSAGE_LOG_EXPORT_BUDGET_MS, now: Date.now, ...overrides };
  const { log, timezone } = params;
  const range = parseRange({ preset: 'custom', from: params.from, to: params.to, bucket: 'day' }, timezone);
  const to = runCreatedAt < range.to ? runCreatedAt : range.to;
  const key = reportObjectKey(accountId, reportId, 'csv');
  const deadline = deps.now() + deps.budgetMs;
  const encoder = new TextEncoder();
  const sink = deps.sink(accountId, key);
  let rowCount = 0;
  let truncated = false;
  let cursor: MessageLogCursor | null = null;
  try {
    await sink.write(encoder.encode(`﻿${messageLogCsvHeader(log.includeText)}`));
    for (;;) {
      const take = Math.min(deps.chunk, deps.maxRows - rowCount);
      const after: MessageLogCursor | null = cursor;
      // One row more than needed tells whether anything is left.
      const rows: MessageLogRow[] = await withTenant({ accountId, role: 'owner' }, async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
        return messageLogRows(tx, accountId, {
          from: range.from, to, channel: log.channel, whatsappConfigId: log.numberId, source: log.source, status: log.status,
          contactIds: log.contactIds, cursor: after, limit: take + 1,
        }, { withText: log.includeText });
      }, getWorkerPrisma());
      const page = rows.slice(0, take);
      if (page.length)
        await sink.write(encoder.encode(page.map((row) =>
          messageLogCsvLine(toMessageLogItem(row, false), log.includeText ? row.content_text ?? null : undefined, timezone)).join('')));
      rowCount += page.length;
      if (rows.length <= take) break;
      if (rowCount >= deps.maxRows || deps.now() >= deadline) {
        truncated = true;
        break;
      }
      const last = page[page.length - 1];
      cursor = { at: last.cursor_at, id: last.id };
    }
    return { key, rowCount, truncated, byteSize: await sink.finish() };
  } catch (error) {
    await sink.abort();
    throw error;
  }
}
