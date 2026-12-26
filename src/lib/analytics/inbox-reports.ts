// The inbox reports (backlog 318, behind INBOX_REPORTS_ENABLED), under Analytics > Conversations, for at most 90 days: customer
// messages outside opening hours, messages sent by kind, inside or outside the 24-hour window, charged or free, and chats closed
// without an answer. Every figure is a split of one that is already shown, so its parts add up to it:
// - received:    customer messages, as the daily figures count them (daily.ts). Open + closed + no hours set. The hours are TODAY'S
//                (inbox/hours.ts decides which week applies to a chat and whether it was open): old hours are not kept.
// - sent:        the 'msg' facts of insights.ts (member and bot messages, not failed, no notes), by kind.
// - WhatsApp:    of those, the ones in WhatsApp chats: in the window or not, and charged + free + not reported.
// - unanswered:  of the 'res' facts of insights.ts, the chats whose last customer message before the closing had no reply before it.
//                A reply is that of first-reply.ts: a member or the AI, never a flow or a template. A chat without any customer
//                message is not counted.
// Not told apart, and the page says so: away replies and sequence messages on Instagram are 'automation' (their send record goes
// after 30 days, or names no message), and messages through the API are 'system' while the message log is off.
//
// Runs in the caller's tenant transaction (RLS) with explicit account_id filters too. Totals follow the other reports (the whole
// workspace); by number a member gets only the numbers they may use, the others as one line. The list has only chats the member
// may open. Counts, member names and number labels; the list also customer names and numbers, masked as in the inbox. No message text.

import { Prisma } from '@prisma/client';

import { ForbiddenError } from '@/lib/auth/errors';
import type { AccountRole } from '@/lib/auth/roles';
import type { TenantTransaction } from '@/lib/db/tenant';
import { chatSchedules } from '@/lib/inbox/hours';
import { channelAccessSql } from '@/lib/inbox/inbox-scope';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { hasOpeningTimes, hoursSlotMinutes, workingHoursTest } from '@/lib/inbox/working-hours';
import { MESSAGE_SOURCE_SQL } from '@/lib/reports/message-log';
import { MESSAGE_LOG_SOURCES } from '@/lib/reports/message-log-config';
import { isFirstReplyMessage } from './first-reply';
import { INBOX_REPORT_MAX_DAYS, UNANSWERED_LIMIT } from './inbox-reports-config';
import { assertFilters, type InsightFilters } from './insights';
import { resolvedAgentOf } from './queries';
import { AnalyticsRangeError, type AnalyticsRange } from './range';

export const MESSAGE_KINDS = [...MESSAGE_LOG_SOURCES, 'sequence'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
/** Why Meta did not charge; 'service' without a detailed reason (messages from before it was kept). */
export const FREE_REASONS = ['freeTier', 'exempt', 'entryPoint', 'service', 'other'] as const;
export type FreeReason = (typeof FREE_REASONS)[number];

export interface NumberFigures {
  /** A number's id; 'hidden' = numbers the member may not use, 'none' = WhatsApp chats without one, 'other' = other channels. */
  key: string;
  label: string | null;
  received: number;
  closed: number;
  sent: number;
  resolved: number;
  unanswered: number;
}

export interface InboxReport {
  received: { total: number; open: number; closed: number; noHours: number };
  sent: { total: number; kinds: Record<MessageKind, number> };
  whatsapp: { total: number; inWindow: number; outside: number; charged: number; free: number; notReported: number; reasons: Record<FreeReason, number> };
  resolved: number;
  unanswered: number;
  numbers: NumberFigures[];
}

export interface UnansweredChat {
  id: string;
  channel: string;
  name: string | null;
  phone: string | null;
  /** Who has the chat, or had it when the closing gave it back to the bot. */
  person: string | null;
  number: string | null;
  at: string;
}

const at = (instant: Date) => Prisma.sql`${instant.toISOString()}::timestamptz`;
const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
const chatWhere = (accountId: string, f: InsightFilters) => Prisma.sql`c.account_id=${accountId}::uuid
  ${f.channel ? Prisma.sql`AND COALESCE(c.channel, 'whatsapp')=${f.channel}` : Prisma.empty}
  ${f.whatsappConfigId ? Prisma.sql`AND c.whatsapp_config_id=${f.whatsappConfigId}::uuid` : Prisma.empty}`;
/** The line of the split by number that chat `c` belongs to. */
const PLACE = Prisma.sql`CASE WHEN COALESCE(c.channel, 'whatsapp')<>'whatsapp' THEN 'other' ELSE COALESCE(c.whatsapp_config_id::text, 'none') END`;

/**
 * SQL boolean: chat `c`, resolved, whose last customer message before the closing got no reply before it. Two short index
 * reads per resolved chat (idx_messages_customer_arrival, messages_conversation_time_idx).
 */
const UNANSWERED = Prisma.sql`COALESCE((SELECT NOT EXISTS (SELECT 1 FROM messages r
      WHERE r.account_id=c.account_id AND r.conversation_id=c.id AND r.created_at >= q.created_at AND r.created_at <= c.resolved_at
        AND (r.created_at > q.created_at OR r.arrival_sequence > q.arrival_sequence) AND ${isFirstReplyMessage('r')})
    FROM (SELECT m.created_at, m.arrival_sequence FROM messages m
      WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer' AND m.created_at <= c.resolved_at
      ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT 1) q), false)`;

async function begin(tx: TenantTransaction, range: AnalyticsRange, filters: InsightFilters): Promise<void> {
  assertFilters(filters);
  if (range.days > INBOX_REPORT_MAX_DAYS) throw new AnalyticsRangeError('Range too long for the inbox reports', 'range_too_long');
  // Compiling costs more than these queries.
  await tx.$queryRaw`SELECT set_config('jit', 'off', true)`;
}

export function freeReason(type: string | null, subtype: string | null): FreeReason {
  if (subtype === 'free_tier') return 'freeTier';
  if (subtype === 'paid_exempt') return 'exempt';
  if (type === 'free_entry_point') return 'entryPoint';
  return type === 'free_customer_service' || type === 'free_group_customer_service' ? 'service' : 'other';
}

interface MessageRow {
  place: string; inbound: boolean; hours: string | null; slot: number | null; kind: MessageKind | null; whatsapp: boolean;
  in_window: boolean | null; billable: boolean | null; type: string | null; subtype: string | null; n: number;
}

export async function inboxReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange, filters: InsightFilters = {}): Promise<InboxReport> {
  await begin(tx, range, filters);
  const acc = Prisma.sql`${accountId}::uuid`;
  // A number is asked about like a chat on it.
  const usable = new Map((await tx.$queryRaw<{ id: string; label: string | null }[]>(Prisma.sql`
    SELECT w.whatsapp_config_id::text AS id, w.label FROM (SELECT account_id, 'whatsapp'::text AS channel, id AS whatsapp_config_id,
        NULL::uuid AS instagram_account_id, COALESCE(NULLIF(display_name, ''), display_phone_number) AS label
      FROM whatsapp_config WHERE account_id=${acc}) w WHERE ${Prisma.raw(channelAccessSql('w'))}`)).map((n) => [n.id, n.label]));
  if (filters.whatsappConfigId && !usable.has(filters.whatsappConfigId.toLowerCase())) throw new ForbiddenError('No access to this number');

  const { schedules, numbers, members } = await chatSchedules(tx, accountId);
  const slotMinutes = hoursSlotMinutes([...schedules.values()].map((s) => s.working_hours));
  // One read of the range and the day before it: the last customer message is carried forward in each chat.
  const messages = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
    WITH seq AS (
      SELECT DISTINCT s.channel_message_id AS mid FROM sequence_message_sends s
      WHERE s.account_id=${acc} AND s.status='sent' AND s.channel_message_id IS NOT NULL AND s.updated_at >= ${at(range.from)}
    ), m AS (
      SELECT m.conversation_id, m.created_at, m.sender_type='customer' AS inbound,
        CASE WHEN m.sender_type='customer' THEN NULL WHEN seq.mid IS NOT NULL THEN 'sequence' ELSE ${Prisma.raw(MESSAGE_SOURCE_SQL)} END AS kind,
        m.pricing_billable, m.pricing_type, m.pricing_subtype,
        max(m.created_at) FILTER (WHERE m.sender_type='customer') OVER (PARTITION BY m.conversation_id
          ORDER BY m.created_at, m.arrival_sequence, m.id ROWS UNBOUNDED PRECEDING) AS asked_at
      FROM messages m LEFT JOIN seq ON seq.mid=m.message_id AND m.sender_type='bot'
      WHERE m.account_id=${acc} AND m.created_at >= ${at(range.from)} - interval '24 hours' AND m.created_at < ${at(range.to)}
        AND (m.sender_type='customer' OR (m.sender_type IN ('agent','bot') AND m.content_type <> 'system' AND m.status <> 'failed'))
    ), x AS (
      SELECT ${PLACE} AS place, m.inbound, m.kind, COALESCE(c.channel, 'whatsapp')='whatsapp' AS whatsapp,
        CASE WHEN NOT m.inbound THEN NULL WHEN c.whatsapp_config_id=ANY(${numbers}::uuid[]) THEN 'n:' || c.whatsapp_config_id::text
          WHEN tw.team_id IS NOT NULL THEN 't:' || tw.team_id::text ELSE 'workspace' END AS hours,
        CASE WHEN m.inbound THEN floor(extract(epoch FROM m.created_at) / ${slotMinutes * 60}::int)::int END AS slot,
        CASE WHEN NOT m.inbound THEN COALESCE(m.created_at < m.asked_at + interval '24 hours', false) END AS in_window,
        CASE WHEN NOT m.inbound THEN m.pricing_billable END AS billable,
        CASE WHEN NOT m.inbound AND NOT m.pricing_billable THEN m.pricing_type END AS type,
        CASE WHEN NOT m.inbound AND NOT m.pricing_billable THEN m.pricing_subtype END AS subtype
      FROM m JOIN conversations c ON c.id=m.conversation_id
        LEFT JOIN unnest(${members.map((w) => w.userId)}::uuid[], ${members.map((w) => w.teamId)}::uuid[]) AS tw(user_id, team_id)
          ON tw.user_id=c.assigned_agent_id
      WHERE m.created_at >= ${at(range.from)} AND ${chatWhere(accountId, filters)}
    )
    SELECT x.*, count(*)::int AS n FROM x GROUP BY place, inbound, kind, whatsapp, hours, slot, in_window, billable, type, subtype`);
  const chats = await tx.$queryRaw<{ place: string; resolved: number; unanswered: number }[]>(Prisma.sql`
    SELECT ${PLACE} AS place, count(*)::int AS resolved, count(*) FILTER (WHERE ${UNANSWERED})::int AS unanswered
    FROM conversations c WHERE ${chatWhere(accountId, filters)} AND c.resolved_at >= ${at(range.from)} AND c.resolved_at < ${at(range.to)} GROUP BY 1`);

  const report: InboxReport = {
    received: { total: 0, open: 0, closed: 0, noHours: 0 },
    sent: { total: 0, kinds: zeros(MESSAGE_KINDS) },
    whatsapp: { total: 0, inWindow: 0, outside: 0, charged: 0, free: 0, notReported: 0, reasons: zeros(FREE_REASONS) },
    resolved: 0, unanswered: 0, numbers: [],
  };
  const lines = new Map<string, NumberFigures>();
  const line = (place: string) => {
    const key = place === 'other' || place === 'none' || usable.has(place) ? place : 'hidden';
    let figures = lines.get(key);
    if (!figures) lines.set(key, figures = { key, label: usable.get(key) ?? null, received: 0, closed: 0, sent: 0, resolved: 0, unanswered: 0 });
    return figures;
  };
  const weeks = new Map([...schedules].map(([key, schedule]) => {
    const isOpen = workingHoursTest(schedule), set = hasOpeningTimes(schedule.working_hours), known = new Map<number, 'open' | 'closed' | 'noHours'>();
    return [key, (slot: number) => {
      let state = known.get(slot);
      // Without opening times only a holiday closes.
      if (!state) known.set(slot, state = !isOpen(new Date(slot * slotMinutes * 60_000)) ? 'closed' : set ? 'open' : 'noHours');
      return state;
    }] as const;
  }));
  for (const row of messages) {
    const figures = line(row.place);
    if (row.inbound) {
      const state = weeks.get(row.hours!)!(row.slot!);
      report.received.total += row.n;
      report.received[state] += row.n;
      figures.received += row.n;
      if (state === 'closed') figures.closed += row.n;
      continue;
    }
    report.sent.total += row.n;
    report.sent.kinds[row.kind!] += row.n;
    figures.sent += row.n;
    if (!row.whatsapp) continue;
    const w = report.whatsapp;
    w.total += row.n;
    w[row.in_window ? 'inWindow' : 'outside'] += row.n;
    w[row.billable === null ? 'notReported' : row.billable ? 'charged' : 'free'] += row.n;
    if (row.billable === false) w.reasons[freeReason(row.type, row.subtype)] += row.n;
  }
  for (const row of chats) {
    const figures = line(row.place);
    figures.resolved += row.resolved;
    figures.unanswered += row.unanswered;
    report.resolved += row.resolved;
    report.unanswered += row.unanswered;
  }
  report.numbers = [...lines.values()].sort((a, b) => b.received - a.received || b.sent - a.sent || a.key.localeCompare(b.key));
  return report;
}

/** The chats closed without an answer that this member may open, newest first, and how many there are. */
export async function unansweredChats(tx: TenantTransaction, member: { accountId: string; userId: string; role: AccountRole }, range: AnalyticsRange,
  filters: InsightFilters = {}, limit: number = UNANSWERED_LIMIT): Promise<{ visible: number; rows: UnansweredChat[] }> {
  await begin(tx, range, filters);
  const { accountId } = member;
  const mask = await loadPhoneMask(tx, member);
  const found = await tx.$queryRaw<(Omit<UnansweredChat, 'at'> & { at: Date; visible: number })[]>(Prisma.sql`
    WITH hit AS (
      SELECT c.id, c.resolved_at, count(*) OVER ()::int AS visible FROM conversations c
      WHERE ${chatWhere(accountId, filters)} AND c.resolved_at >= ${at(range.from)} AND c.resolved_at < ${at(range.to)}
        AND ${conversationVisible('c')} AND ${UNANSWERED}
      ORDER BY c.resolved_at DESC, c.id LIMIT ${limit}
    ), named AS (
      SELECT hit.visible, c.id, c.resolved_at, COALESCE(c.channel, 'whatsapp') AS channel, c.whatsapp_config_id, c.contact_id,
        ${resolvedAgentOf(accountId, 'c')} AS holder
      FROM hit JOIN conversations c ON c.account_id=${accountId}::uuid AND c.id=hit.id
    )
    SELECT n.visible, n.id::text AS id, n.channel, ct.name, ct.phone, n.resolved_at AS at,
      (SELECT p.full_name FROM profiles p WHERE p.user_id=n.holder LIMIT 1) AS person,
      (SELECT COALESCE(NULLIF(w.display_name, ''), w.display_phone_number) FROM whatsapp_config w
        WHERE w.account_id=${accountId}::uuid AND w.id=n.whatsapp_config_id) AS number
    FROM named n LEFT JOIN contacts ct ON ct.account_id=${accountId}::uuid AND ct.id=n.contact_id
    ORDER BY n.resolved_at DESC, n.id`);
  return {
    visible: found[0]?.visible ?? 0,
    rows: found.map(({ visible: _visible, ...row }) => {
      void _visible;
      return {
        ...row, at: row.at.toISOString(),
        // A name can be a phone number.
        name: mask && row.name ? maskPhonesInText(row.name) : row.name,
        phone: mask && row.phone ? String(maskContactIdentifier(row.phone)) : row.phone,
      };
    }),
  };
}
