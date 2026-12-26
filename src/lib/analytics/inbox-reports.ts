// The inbox reports (backlog 318, behind INBOX_REPORTS_ENABLED), under Analytics > Conversations, for at most 90 days: customer
// messages outside opening hours, messages sent by kind, inside or outside the 24-hour window, charged or free, and chats closed
// without an answer. Every figure is a split of one that is already shown, so its parts add up to it:
// - received:    customer messages, as the daily figures count them (daily.ts). Open + closed + no hours set. The hours are TODAY'S
//                (inbox/hours.ts decides which week applies to a chat and whether it was open): old hours are not kept.
// - sent:        the 'msg' facts of insights.ts (member and bot messages, not failed, no notes), by kind.
// - WhatsApp:    of those, the ones in WhatsApp chats: in the window or not, and charged + free + not reported. Meta's `billable`
//                decides, and where it is missing (Meta will drop it) the type: 'regular' is charged, 'free_...' is free.
// - unanswered:  of the 'res' facts of insights.ts, the chats not in Spam in which the customer wrote and got no reply at all
//                between the last opening and the closing. A reply is that of first-reply.ts: a member or the AI, never a flow or a
//                template. So a chat that was answered and ended with "Thanks!" is not counted, nor one without a customer message.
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
import { notSpamSql, spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { hasOpeningTimes, hoursSlotMinutes, localClock, workingHoursTest } from '@/lib/inbox/working-hours';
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
  /** Chats in Spam are not among the unanswered (spam protection is on). */
  spamLeftOut: boolean;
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
 * SQL boolean: chat `c`, resolved and not in Spam, in which the customer wrote and got no reply at all since its last opening. Short
 * index reads per resolved chat (messages by account, chat and time). For a chat that was reopened, the customer's message counts
 * from the closing it was reopened from, because the message that reopens a chat can reach us late; a reply counts from reopened_at,
 * with the five minutes of inbox/conversation-list.ts, or from that message when it is older. So a follow-up sent after the closing
 * is no answer to a later question. A first cycle has no lower limit. Nor has a chat reopened before reopened_at was kept (November
 * 2026): it counts only if nobody ever replied in it, so it can be missing here, never listed wrongly.
 */
const ofChat = (m: string) => Prisma.raw(`${m}.account_id=c.account_id AND ${m}.conversation_id=c.id AND ${m}.created_at <= c.resolved_at`);
const unanswered = () => Prisma.sql`(SELECT q.asked IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM messages r WHERE ${ofChat('r')} AND r.created_at > LEAST(q.asked, q.opened) AND ${isFirstReplyMessage('r')})
    FROM (SELECT o.opened, (SELECT max(m.created_at) FROM messages m WHERE ${ofChat('m')} AND m.sender_type='customer'
          AND m.created_at > COALESCE(o.closed, o.opened)) AS asked
      FROM (SELECT p.closed, CASE WHEN c.reopened_at IS NULL THEN '-infinity'::timestamptz
            ELSE GREATEST(c.reopened_at - interval '5 minutes', p.closed) END AS opened
        FROM (SELECT max(e.created_at) AS closed FROM conversation_handling_events e WHERE e.account_id=c.account_id
            AND e.conversation_id=c.id AND e.kind='resolved' AND e.created_at < c.reopened_at) p OFFSET 0) o OFFSET 0) q) ${notSpamSql('c')}`;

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
  // OFFSET 0: the kind is worked out before the sort, which then does not carry the message's payload.
  const messages = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
    WITH seq AS (
      SELECT DISTINCT s.channel_message_id AS mid FROM sequence_message_sends s
      WHERE s.account_id=${acc} AND s.status='sent' AND s.channel_message_id IS NOT NULL AND s.updated_at >= ${at(range.from)}
    ), narrow AS (
      SELECT m.id, m.conversation_id, m.created_at, m.arrival_sequence, m.sender_type='customer' AS inbound,
        CASE WHEN m.sender_type='customer' THEN NULL WHEN seq.mid IS NOT NULL THEN 'sequence' ELSE ${Prisma.raw(MESSAGE_SOURCE_SQL)} END AS kind,
        COALESCE(m.pricing_billable, CASE WHEN m.pricing_type='regular' THEN true WHEN m.pricing_type LIKE 'free\\_%' THEN false END) AS billable,
        m.pricing_type, m.pricing_subtype
      FROM messages m LEFT JOIN seq ON seq.mid=m.message_id AND m.sender_type='bot'
      WHERE m.account_id=${acc} AND m.created_at >= ${at(range.from)} - interval '24 hours' AND m.created_at < ${at(range.to)}
        AND (m.sender_type='customer' OR (m.sender_type IN ('agent','bot') AND m.content_type <> 'system' AND m.status <> 'failed'))
      OFFSET 0
    ), m AS (
      SELECT n.*, max(n.created_at) FILTER (WHERE n.inbound) OVER (PARTITION BY n.conversation_id
        ORDER BY n.created_at, n.arrival_sequence, n.id ROWS UNBOUNDED PRECEDING) AS asked_at FROM narrow n
    ), x AS (
      SELECT ${PLACE} AS place, m.inbound, m.kind, COALESCE(c.channel, 'whatsapp')='whatsapp' AS whatsapp,
        CASE WHEN NOT m.inbound THEN NULL WHEN c.whatsapp_config_id=ANY(${numbers}::uuid[]) THEN 'n:' || c.whatsapp_config_id::text
          WHEN tw.team_id IS NOT NULL THEN 't:' || tw.team_id::text ELSE 'workspace' END AS hours,
        CASE WHEN m.inbound THEN floor(extract(epoch FROM m.created_at) / ${slotMinutes * 60}::int)::int END AS slot,
        CASE WHEN NOT m.inbound THEN COALESCE(m.created_at < m.asked_at + interval '24 hours', false) END AS in_window,
        CASE WHEN NOT m.inbound THEN m.billable END AS billable,
        CASE WHEN NOT m.inbound AND NOT m.billable THEN m.pricing_type END AS type,
        CASE WHEN NOT m.inbound AND NOT m.billable THEN m.pricing_subtype END AS subtype
      FROM m JOIN conversations c ON c.id=m.conversation_id
        LEFT JOIN unnest(${members.map((w) => w.userId)}::uuid[], ${members.map((w) => w.teamId)}::uuid[]) AS tw(user_id, team_id)
          ON tw.user_id=c.assigned_agent_id
      WHERE m.created_at >= ${at(range.from)} AND ${chatWhere(accountId, filters)}
    )
    SELECT x.*, count(*)::int AS n FROM x GROUP BY place, inbound, kind, whatsapp, hours, slot, in_window, billable, type, subtype`);
  const chats = await tx.$queryRaw<{ place: string; resolved: number; unanswered: number }[]>(Prisma.sql`
    SELECT ${PLACE} AS place, count(*)::int AS resolved, count(*) FILTER (WHERE ${unanswered()})::int AS unanswered
    FROM conversations c WHERE ${chatWhere(accountId, filters)} AND c.resolved_at >= ${at(range.from)} AND c.resolved_at < ${at(range.to)} GROUP BY 1`);

  const report: InboxReport = {
    received: { total: 0, open: 0, closed: 0, noHours: 0 },
    sent: { total: 0, kinds: zeros(MESSAGE_KINDS) },
    whatsapp: { total: 0, inWindow: 0, outside: 0, charged: 0, free: 0, notReported: 0, reasons: zeros(FREE_REASONS) },
    resolved: 0, unanswered: 0, spamLeftOut: spamProtectionEnabled(), numbers: [],
  };
  const lines = new Map<string, NumberFigures>();
  const line = (place: string) => {
    const key = place === 'other' || place === 'none' || usable.has(place) ? place : 'hidden';
    let figures = lines.get(key);
    if (!figures) lines.set(key, figures = { key, label: usable.get(key) ?? null, received: 0, closed: 0, sent: 0, resolved: 0, unanswered: 0 });
    return figures;
  };
  const clock = localClock();
  const weeks = new Map([...schedules].map(([key, schedule]) => {
    const isOpen = workingHoursTest(schedule, clock), set = hasOpeningTimes(schedule.working_hours), known = new Map<number, 'open' | 'closed' | 'noHours'>();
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
        AND ${conversationVisible('c')} AND ${unanswered()}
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
