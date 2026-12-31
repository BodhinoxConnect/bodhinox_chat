// The "Failed messages" report (v1.1-g, behind FAILURE_REPORT_ENABLED): why the workspace's outgoing
// WhatsApp and Instagram messages failed in a range, grouped by Meta's error code through the failure
// catalogue (src/lib/whatsapp/failure-reasons.ts).
//
// Counts failed chat messages (messages, status 'failed', not from the customer) and failed campaign
// recipients (broadcast_recipients, status 'failed'). A campaign message is both a messages row and a
// recipient row with the same Meta id: it is counted once, as a campaign. A campaign's thread message is
// a campaign by its own marker (interactive_payload.broadcast_id), so it stays a campaign after "Retry
// failed" clears the recipient's Meta id and for a member who can see the chat but not the campaign; each
// failed send attempt counts once. Rows without a Meta id (refused before sending) count on their own.
// Campaign recipients are dated by sent_at, else the campaign start. Instagram failures are shown without
// a code (the catalogue is WhatsApp's; Instagram's codes mean other things).
// An uncertain campaign send is only counted (reason outcome_unclear); nothing here sends or clears.
//
// Runs in the caller's tenant transaction (RLS) with explicit account_id filters too; a limited agent or
// viewer sees only the numbers and accounts they are granted. Output is codes, ids and counts only:
// never Meta's error text, message content, phone numbers, contact or campaign names.

import { Prisma } from '@prisma/client';

import type { AccountRole } from '@/lib/auth/roles';
import type { TenantTransaction } from '@/lib/db/tenant';
import { channelAccessSql, SESSION_ROLE_SQL } from '@/lib/inbox/inbox-scope';
import { csvCell } from '@/lib/audience/csv-cell';
import {
  FAILURE_GROUPS,
  failureReasonFor,
  type FailureAction,
  type FailureGroup,
  type FailureReasonId,
  type FailureRetry,
} from '@/lib/whatsapp/failure-reasons';
import { everyNumberSql, PERSON_NUMBER, personNumberSql } from '@/lib/broadcasts/several-numbers';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { FAILURE_REPORT_MAX_DAYS } from './failures-config';
import type { InsightFilters } from './insights';
import { AnalyticsRangeError, bucketKeys, type AnalyticsRange } from './range';

export interface FailureReasonRow {
  /** Meta's error code; null when none was recorded. */
  code: number | null;
  reason: FailureReasonId;
  group: FailureGroup;
  retry: FailureRetry;
  action: FailureAction | null;
  chat: number;
  campaign: number;
  total: number;
  /** Automatic retries logged for this code (owners and admins); null for agents and viewers. */
  autoRetried: number | null;
}

export interface FailureReport {
  total: number;
  chat: number;
  campaign: number;
  groups: { group: FailureGroup; total: number }[];
  reasons: FailureReasonRow[];
  metaLimits: FailureReasonRow[];
  /** Failed messages per bucket of the range (zero-filled). */
  series: { key: string; chat: number; campaign: number }[];
  maxDays: typeof FAILURE_REPORT_MAX_DAYS;
}

/**
 * SQL boolean: the member may see the campaign `b` (recipient `r`). broadcasts has no Instagram account
 * id, so an Instagram campaign is checked through the recipient's conversation. A campaign with no
 * number is hidden from limited members, as conversations are.
 */
const CAMPAIGN_ACCESS_SQL = `(${SESSION_ROLE_SQL} NOT IN ('agent','viewer')
  OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id = b.account_id AND s.user_id = app_user_id())
  OR (b.channel <> 'instagram' AND EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id = b.account_id
    AND g.user_id = app_user_id() AND g.whatsapp_config_id = ${PERSON_NUMBER}))
  OR (b.channel = 'instagram' AND EXISTS (SELECT 1 FROM conversations ic WHERE ic.account_id = r.account_id
    AND ic.id = r.conversation_id AND ${channelAccessSql('ic')})))`;

/**
 * The same rule for a report of WhatsApp campaigns only, alias `b` (the combined campaign report): owners and
 * admins, members without a channel limit, and members granted the campaign's number (with several, backlog 74: all of them).
 */
export const WHATSAPP_CAMPAIGN_ACCESS_SQL = Prisma.sql`(${Prisma.raw(SESSION_ROLE_SQL)} NOT IN ('agent','viewer')
  OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id = b.account_id AND s.user_id = app_user_id())
  OR ${everyNumberSql('b', (id) => Prisma.sql`EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id = b.account_id
    AND g.user_id = app_user_id() AND g.whatsapp_config_id = ${id})`)})`;

export async function failureReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  filters: InsightFilters, role: AccountRole): Promise<FailureReport> {
  if (range.days > FAILURE_REPORT_MAX_DAYS) throw new AnalyticsRangeError('Range too long for the failure report');
  const acc = Prisma.sql`${accountId}::uuid`;
  const from = Prisma.sql`${range.from.toISOString()}::timestamptz`;
  const to = Prisma.sql`${range.to.toISOString()}::timestamptz`;
  const channel = filters.channel ?? null;
  const number = filters.whatsappConfigId ?? null;
  const chatChannel = channel ? Prisma.sql`AND COALESCE(c.channel,'whatsapp') = ${channel}` : Prisma.empty;
  const chatNumber = number
    ? Prisma.sql`AND COALESCE(c.channel,'whatsapp') = 'whatsapp' AND COALESCE(c.whatsapp_config_id, (SELECT id FROM dn)) = ${number}::uuid`
    : Prisma.empty;
  const campaignChannel = channel ? Prisma.sql`AND b.channel = ${channel}` : Prisma.empty;
  const campaignNumber = number
    ? Prisma.sql`AND b.channel = 'whatsapp' AND COALESCE(${personNumberSql}, (SELECT id FROM dn)) = ${number}::uuid`
    : Prisma.empty;
  const sentAt = Prisma.sql`COALESCE(r.sent_at, b.started_at, b.created_at)`;

  const rows = await tx.$queryRaw<{ code: number | null; uncertain: boolean; chat: number; campaign: number; day: string }[]>`
    WITH dn AS (
      SELECT CASE WHEN bool_or(w.is_default) OR count(*)=1 THEN (array_agg(w.id ORDER BY w.is_default DESC, w.created_at))[1] END AS id
      FROM whatsapp_config w WHERE w.account_id=${acc}),
    f AS (
      SELECT COALESCE(m.message_id, 'm:' || m.id::text) AS k,
        CASE WHEN COALESCE(c.channel,'whatsapp') = 'instagram' THEN NULL ELSE m.error_code END AS code,
        CASE WHEN m.interactive_payload->>'broadcast_id' IS NOT NULL THEN 1 ELSE 0 END AS campaign, false AS uncertain,
        m.created_at AS at, false AS person
      FROM messages m JOIN conversations c ON c.account_id = m.account_id AND c.id = m.conversation_id
      WHERE m.account_id=${acc} AND m.created_at >= ${from} AND m.created_at < ${to}
        AND m.status = 'failed' AND m.sender_type <> 'customer'
        AND ${Prisma.raw(channelAccessSql('c'))}
        ${chatChannel} ${chatNumber}
      UNION ALL
      SELECT COALESCE(r.whatsapp_message_id, 'r:' || r.id::text), CASE WHEN b.channel = 'instagram' THEN NULL ELSE r.error_code END, 1,
        (r.outcome_uncertain_at IS NOT NULL OR r.error_message IS NOT DISTINCT FROM ${UNCERTAIN_SEND_MESSAGE}),
        ${sentAt}, true
      FROM broadcasts b JOIN broadcast_recipients r ON r.account_id = b.account_id AND r.broadcast_id = b.id AND r.status = 'failed'
      WHERE b.account_id=${acc} AND b.channel <> 'sms' AND b.created_at < ${to} AND b.created_at >= ${from} - interval '${Prisma.raw(String(FAILURE_REPORT_MAX_DAYS))} days'
        AND ${sentAt} >= ${from} AND ${sentAt} < ${to}
        AND ${Prisma.raw(CAMPAIGN_ACCESS_SQL)}
        ${campaignChannel} ${campaignNumber}
    ),
    -- A campaign message has a row in the chat and one on the person. The person's code says more: an answer about a price
    -- or a dropped held message is stored there as the negative of Meta's code (send-refusal-codes).
    d AS (SELECT k, COALESCE(max(code) FILTER (WHERE person), max(code)) AS code, max(campaign) AS campaign, bool_or(uncertain) AS uncertain, min(f.at) AS at FROM f GROUP BY k)
    SELECT code, uncertain, to_char(date_trunc(${range.bucket}::text, d.at AT TIME ZONE ${range.timezone}), 'YYYY-MM-DD') AS day,
      count(*) FILTER (WHERE campaign = 0)::int AS chat, count(*) FILTER (WHERE campaign = 1)::int AS campaign
    FROM d GROUP BY 1, 2, 3`;

  let retried: Map<number, number> | null = null;
  if (role === 'owner' || role === 'admin') {
    // Scoped by the same channel and number filters as the counts (retries are WhatsApp sends; a log row
    // belongs to its campaign's or conversation's number, else the default number).
    const retryChannel = channel ? Prisma.sql`AND COALESCE(b.channel, c.channel, 'whatsapp') = ${channel}` : Prisma.empty;
    const retryNumber = number
      ? Prisma.sql`AND COALESCE(${personNumberSql}, c.whatsapp_config_id, (SELECT id FROM dn)) = ${number}::uuid`
      : Prisma.empty;
    const log = await tx.$queryRaw<{ reason_code: string; n: number }[]>`
      WITH dn AS (
        SELECT CASE WHEN bool_or(w.is_default) OR count(*)=1 THEN (array_agg(w.id ORDER BY w.is_default DESC, w.created_at))[1] END AS id
        FROM whatsapp_config w WHERE w.account_id=${acc})
      SELECT l.reason_code, count(*)::int AS n FROM send_retry_log l
        LEFT JOIN broadcasts b ON b.account_id = l.account_id AND b.id = l.broadcast_id
        LEFT JOIN broadcast_recipients r ON r.account_id = l.account_id AND r.id = l.recipient_id
        LEFT JOIN conversations c ON c.account_id = l.account_id AND c.id = l.conversation_id
      WHERE l.account_id=${acc} AND l.created_at >= ${from} AND l.created_at < ${to}
        AND l.outcome = 'retrying' AND l.reason_code LIKE 'meta\\_%'
        ${retryChannel} ${retryNumber}
      GROUP BY l.reason_code`;
    retried = new Map();
    for (const l of log) {
      const code = Number(l.reason_code.slice(5));
      if (Number.isInteger(code)) retried.set(code, (retried.get(code) ?? 0) + Number(l.n));
    }
  }
  return buildReport(rows, retried, bucketKeys(range));
}

/**
 * Pure: the report from the query's rows (code, uncertain, chat, campaign, and the bucket `day` they
 * fell in), the retry counts per code and the range's bucket keys for the series.
 */
export function buildReport(rows: { code: number | null; uncertain: boolean; chat: number; campaign: number; day?: string }[],
  retried: Map<number, number> | null, keys: string[] = []): FailureReport {
  const merged = new Map<string, FailureReasonRow>();
  for (const row of rows) {
    const raw = row.code === null || row.code === undefined ? null : Number(row.code);
    const reason = failureReasonFor(raw, { uncertain: row.uncertain });
    // Our own skips have a negative code that means nothing to a reader; the reason says it.
    const code = raw !== null && raw < 0 ? null : raw;
    const key = `${code ?? ''}|${reason.id}`;
    const entry = merged.get(key) ?? {
      code, reason: reason.id, group: reason.group, retry: reason.retry, action: reason.action ?? null,
      chat: 0, campaign: 0, total: 0,
      autoRetried: retried === null ? null : code !== null && reason.id !== 'outcome_unclear' ? retried.get(code) ?? 0 : 0,
    };
    entry.chat += Number(row.chat);
    entry.campaign += Number(row.campaign);
    entry.total = entry.chat + entry.campaign;
    merged.set(key, entry);
  }
  const reasons = [...merged.values()].filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total || (a.code ?? Number.MAX_SAFE_INTEGER) - (b.code ?? Number.MAX_SAFE_INTEGER) || a.reason.localeCompare(b.reason));
  const groups = FAILURE_GROUPS
    .map((group) => ({ group, total: reasons.filter((r) => r.group === group).reduce((n, r) => n + r.total, 0) }))
    .filter((g) => g.total > 0);
  const chat = reasons.reduce((n, r) => n + r.chat, 0);
  const campaign = reasons.reduce((n, r) => n + r.campaign, 0);
  // Meta limits the automatic retry got past: no failed message, but Meta did throttle sends. Shown in
  // the Meta limits card only (0 failed), never in the totals or the reasons table.
  const metaLimits = reasons.filter((r) => r.group === 'meta_limit');
  for (const [code, n] of retried ?? []) {
    const reason = failureReasonFor(code);
    if (n <= 0 || reason.group !== 'meta_limit' || metaLimits.some((r) => r.code === code)) continue;
    metaLimits.push({ code, reason: reason.id, group: reason.group, retry: reason.retry, action: reason.action ?? null,
      chat: 0, campaign: 0, total: 0, autoRetried: n });
  }
  const byDay = new Map(keys.map((key) => [key, { key, chat: 0, campaign: 0 }]));
  for (const row of rows) {
    const point = row.day === undefined ? undefined : byDay.get(row.day);
    if (!point) continue;
    point.chat += Number(row.chat);
    point.campaign += Number(row.campaign);
  }
  return {
    total: chat + campaign, chat, campaign, groups, reasons,
    metaLimits,
    series: [...byDay.values()],
    maxDays: FAILURE_REPORT_MAX_DAYS,
  };
}

/** The report as CSV: machine ids and counts only (no translated or Meta text), BOM, CRLF. */
export function failureReportCsv(report: FailureReport): string {
  const lines = [['code', 'group', 'reason', 'retry', 'chat', 'campaign', 'total'].join(',')];
  for (const r of report.reasons)
    lines.push([r.code ?? '', r.group, r.reason, r.retry, r.chat, r.campaign, r.total].map(csvCell).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}
