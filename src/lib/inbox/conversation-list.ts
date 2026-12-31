// The inbox conversation list, paged and filtered in SQL (batch 7). Server only.
//
// Every filter the list offers (views and folders, channel, number, agent,
// tags, company, consent, search, the 24-hour window; v3.0-b: last message
// dates, campaign, custom field, who replied last) is one WHERE over
// `conversations c LEFT JOIN contacts ct`, always with the account and the
// member's agent visibility (inbox-scope.ts), and with the member's own
// pending snoozes left out (except in the Reminders folder and Archived). Pages are keyset
// pages in the list's order: latest activity first (last_message_at DESC
// NULLS LAST, id), or, for the open-window queue, the window closing soonest
// first. Rows come back in the shape the browser's conversations resource
// read gives (contracts.ts columns, contact with its tags), numbers masked for
// a masked member. Nothing here is logged.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getResource } from '@/lib/data/contracts';
import { inboxFiltersV2Enabled } from './filters-v2-flag';
import { handledBySql } from './handling-history';
import { notHolding } from './holding-mark';
import { labelOfFilter, listOrder, showsSnoozed, type InboxFilter, type InboxListQuery, type ListOrder } from './inbox-filters';
import { conversationVisibleSql } from './inbox-scope';
import { chatToolsEnabled } from './chat-tools-flag';
import { hideMessagesEnabled } from './hidden-message';
import { MEMBER_STATE_COLUMNS, UNREAD_FOR_ME } from './member-state';
import { loadPhoneMask, maskContactRow, maskedPhoneSearchSql } from './masking-apply';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import { messageSearchVector, transcriptSearchVector } from './message-search';
import { spamProtectionEnabled, whatsappBlockEnabled } from './spam/config';
import { AD_WINDOW_COLUMNS } from '@/lib/meta-ads/free-window-sql';
import { adLeadFollowupEnabled } from '@/lib/meta-ads/lead-followup-flag';
import { messengerEnabled } from '@/lib/messenger/config';
import { webchatEnabled } from '@/lib/webchat/config';
import { archivedSql, closeToolsEnabled, inboxRulesEnabled, inboxArchiveEnabled, resolveHandbackEnabled, resolveSummaryEnabled, scheduleToolsEnabled } from './resolve-flags';

/** Rows per page. */
export const INBOX_PAGE_SIZE = 50;
export const MAX_INBOX_PAGE_SIZE = 100;
/** Most ids one membership check (`ids=`) takes. */
export const MAX_LOOKUP_IDS = 100;
/** Most changed rows one resync returns; past it the browser reloads its first page. */
export const MAX_CHANGED_ROWS = 200;
const STATEMENT_TIMEOUT_MS = 8_000;

export class InboxListError extends Error {
  readonly status = 400;
  constructor(readonly code: 'invalid_request' | 'invalid_cursor') {
    super(code);
    this.name = 'InboxListError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

// ---------------------------------------------------------------- SQL pieces

/** Latest customer message (the 24-hour window), as the conversations resource computes it (repositories/query.ts). */
const LAST_CUSTOMER = Prisma.raw(`(SELECT max(lcm.created_at) FROM messages lcm
  WHERE lcm.account_id = c.account_id AND lcm.conversation_id = c.id AND lcm.sender_type = 'customer')`);
/** Latest successful business reply, as the conversations resource computes it. A holding reply (A04) is not one. */
const LAST_REPLY = Prisma.raw(`(SELECT max(lr.created_at) FROM messages lr
  WHERE lr.account_id = c.account_id AND lr.conversation_id = c.id AND lr.sender_type IN ('agent','bot')
    AND lr.status IN ('sent','delivered','read') AND lr.content_type NOT IN ('template','system') AND ${notHolding('lr')})`);
/**
 * The 24-hour window is open. last_message_at is never older than the latest
 * customer message, so the cheap indexed bound (with an hour of slack for
 * provider timestamps) skips the per-row lookup for every older conversation.
 */
const WINDOW_OPEN = Prisma.sql`(c.last_message_at > now() - interval '25 hours' AND ${LAST_CUSTOMER} > now() - interval '24 hours')`;
const WAITING = Prisma.sql`(c.status <> 'closed' AND ${LAST_CUSTOMER} IS NOT NULL
  AND (${LAST_REPLY} IS NULL OR ${LAST_CUSTOMER} > ${LAST_REPLY}))`;
const ME = Prisma.raw('app_user_id()');
/** A pending snooze of the member's own hides the conversation until it wakes. */
const NOT_SNOOZED = Prisma.sql`NOT EXISTS (SELECT 1 FROM conversation_reminders snz
  WHERE snz.account_id = c.account_id AND snz.conversation_id = c.id AND snz.user_id = ${ME}
    AND snz.kind = 'snooze' AND snz.status = 'pending' AND snz.remind_at > now())`;
const FROM = Prisma.sql`conversations c LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id`;
const TRUE = Prisma.sql`TRUE`;
/** v3.0-b: the workspace time zone (Settings > Workspace), read once per query. */
const WORKSPACE_TZ = Prisma.raw(`COALESCE((SELECT s.timezone FROM workspace_inbox_settings s WHERE s.account_id = app_account_id()), 'Asia/Kolkata')`);

const and = (parts: Prisma.Sql[]) => (parts.length ? Prisma.join(parts, ' AND ') : TRUE);

function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** The view or folder (inbox-filters.ts matchesInboxFilter, in SQL). */
export function folderSql(filter: InboxFilter): Prisma.Sql {
  const label = labelOfFilter(filter);
  if (label)
    return Prisma.sql`EXISTS (SELECT 1 FROM conversation_label_links l
      WHERE l.account_id = c.account_id AND l.conversation_id = c.id AND l.label_id = ${label}::uuid)`;
  switch (filter) {
    case 'all':
      return TRUE;
    case 'open':
    case 'pending':
      // Open includes legacy rows still stored as 'pending' (inbox-filters.ts isOpenStatus).
      return Prisma.sql`c.status IN ('open', 'pending')`;
    case 'closed':
      return Prisma.sql`c.status = 'closed'`;
    case 'unread':
      // A01: also the chats the member marked unread for themselves.
      return chatToolsEnabled() ? Prisma.sql`(c.unread_count > 0 OR ${UNREAD_FOR_ME})` : Prisma.sql`c.unread_count > 0`;
    case 'waiting':
      return WAITING;
    case 'unassigned':
      return Prisma.sql`(c.status <> 'closed' AND c.assigned_agent_id IS NULL)`;
    case 'mine':
      return Prisma.sql`(c.status <> 'closed' AND c.assigned_agent_id = ${ME})`;
    case 'my-team':
      return Prisma.sql`EXISTS (SELECT 1 FROM team_members mine
        JOIN team_members theirs ON theirs.account_id = mine.account_id AND theirs.team_id = mine.team_id
        WHERE mine.account_id = c.account_id AND mine.user_id = ${ME} AND theirs.user_id = c.assigned_agent_id)`;
    case 'expiring-soon':
      // Waiting, and the window closes within two hours.
      return Prisma.sql`(${WAITING} AND ${WINDOW_OPEN} AND ${LAST_CUSTOMER} <= now() - interval '22 hours')`;
    case 'lifecycle-resolved':
      return Prisma.sql`c.status = 'closed'`;
    case 'lifecycle-assigned':
      return Prisma.sql`(c.status <> 'closed' AND c.assigned_agent_id IS NOT NULL)`;
    case 'lifecycle-bot':
      return Prisma.sql`(c.status <> 'closed' AND c.assigned_agent_id IS NULL AND c.lifecycle_state = 'bot')`;
    case 'lifecycle-requesting':
      return Prisma.sql`(c.status <> 'closed' AND c.assigned_agent_id IS NULL AND c.lifecycle_state <> 'bot')`;
    case 'favourites':
      return Prisma.sql`EXISTS (SELECT 1 FROM conversation_favourites f
        WHERE f.account_id = c.account_id AND f.conversation_id = c.id AND f.user_id = ${ME})`;
    case 'reminders':
      return Prisma.sql`EXISTS (SELECT 1 FROM conversation_reminders r
        WHERE r.account_id = c.account_id AND r.conversation_id = c.id AND r.user_id = ${ME} AND r.status = 'pending')`;
    case 'failed':
      // failed-outbound.ts: the latest team message failed, in the last 30 days.
      return Prisma.sql`(c.last_message_at > now() - interval '30 days' AND (SELECT m.status FROM messages m
        WHERE m.account_id = c.account_id AND m.conversation_id = c.id AND m.sender_type IN ('agent','bot')
        ORDER BY m.created_at DESC, m.id DESC LIMIT 1) = 'failed')`;
    case 'spam':
      // spamSql picks the chats.
      return spamProtectionEnabled() ? TRUE : Prisma.sql`FALSE`;
    case 'from-ads':
      return adLeadFollowupEnabled()
        ? Prisma.sql`EXISTS (SELECT 1 FROM ad_referrals r WHERE r.account_id = c.account_id AND r.conversation_id = c.id)`
        : Prisma.sql`FALSE`;
    case 'archived':
      // archiveSql picks the chats.
      return inboxArchiveEnabled() ? TRUE : Prisma.sql`FALSE`;
    case 'blocked':
      // `ct` is in scope wherever a query's own filter gets here (FROM); countsFor's first query names only fixed views.
      return inboxFiltersV2Enabled() ? Prisma.sql`ct.blocked_at IS NOT NULL` : Prisma.sql`FALSE`;
    default:
      return Prisma.sql`FALSE`;
  }
}

/** The narrowing beside the view: channel tab, number, Instagram account, Facebook Page, agent, tags, company, consent, the v3.0-b filters, search. */
export function narrowingSql(query: InboxListQuery, maskPhones: boolean): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (query.channel) parts.push(Prisma.sql`c.channel = ${query.channel}`);
  if (query.numberId === 'none') parts.push(Prisma.sql`(c.channel = 'whatsapp' AND c.whatsapp_config_id IS NULL)`);
  else if (query.numberId) parts.push(Prisma.sql`(c.channel = 'whatsapp' AND c.whatsapp_config_id = ${query.numberId}::uuid)`);
  if (query.instagramAccountId === 'none') parts.push(Prisma.sql`(c.channel = 'instagram' AND c.instagram_account_id IS NULL)`);
  else if (query.instagramAccountId) parts.push(Prisma.sql`(c.channel = 'instagram' AND c.instagram_account_id = ${query.instagramAccountId}::uuid)`);
  if (query.messengerPageId) parts.push(Prisma.sql`(c.channel = 'messenger' AND c.messenger_page_id = ${query.messengerPageId}::uuid)`);
  if (query.agent?.mode === 'handled') parts.push(handledBySql(query.agent.memberId));
  else if (query.agent) parts.push(Prisma.sql`c.assigned_agent_id = ${query.agent.memberId}::uuid`);
  if (query.tagIds.length)
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM contact_tags x
      WHERE x.account_id = c.account_id AND x.contact_id = c.contact_id AND x.tag_id = ANY(${query.tagIds}::uuid[]))`);
  if (query.company !== null) parts.push(Prisma.sql`btrim(ct.company) = ${query.company}`);
  // WhatsApp consent: Instagram chats have their own subscription, so they drop out.
  if (query.consent === 'opted_out') parts.push(Prisma.sql`(c.channel = 'whatsapp' AND ct.opted_out_at IS NOT NULL)`);
  if (query.consent === 'opted_in')
    parts.push(Prisma.sql`(c.channel = 'whatsapp' AND ct.opted_out_at IS NULL AND ct.opted_in_at IS NOT NULL)`);
  if (query.consent === 'none')
    parts.push(Prisma.sql`(c.channel = 'whatsapp' AND ct.opted_out_at IS NULL AND ct.opted_in_at IS NULL)`);
  // v3.0-b (parseListQuery leaves all five null while the switch is off). Whole days in the workspace time zone; bare
  // bounds on last_message_at, so they stay a range on conversations_list_order_idx.
  if (query.lastFrom) parts.push(Prisma.sql`c.last_message_at >= (${query.lastFrom}::date::timestamp AT TIME ZONE ${WORKSPACE_TZ})`);
  if (query.lastTo) parts.push(Prisma.sql`c.last_message_at < ((${query.lastTo}::date + 1)::timestamp AT TIME ZONE ${WORKSPACE_TZ})`);
  // Was sent a campaign, in the chat of the number it went out from; an Instagram recipient names its exact chat.
  if (query.campaign)
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM broadcast_recipients br
      JOIN broadcasts b ON b.account_id = br.account_id AND b.id = br.broadcast_id
      WHERE br.account_id = c.account_id AND br.contact_id = c.contact_id AND br.sent_at IS NOT NULL AND b.channel = c.channel
        AND (COALESCE(br.whatsapp_config_id, b.whatsapp_config_id) IS NULL OR c.whatsapp_config_id IS NULL OR COALESCE(br.whatsapp_config_id, b.whatsapp_config_id) = c.whatsapp_config_id)
        AND (b.channel <> 'instagram' OR br.conversation_id IS NULL OR br.conversation_id = c.id)
        ${query.campaign === 'any' ? Prisma.empty : Prisma.sql`AND br.broadcast_id = ${query.campaign}::uuid`})`);
  if (query.customField) {
    const { id, op, value } = query.customField;
    const holds = op === 'set' ? Prisma.sql`btrim(COALESCE(v.value, '')) <> ''`
      : op === 'contains' ? Prisma.sql`v.value ILIKE ${likePattern(value)}`
        : Prisma.sql`lower(btrim(v.value)) = lower(${value})`;
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM contact_custom_values v
      WHERE v.account_id = c.account_id AND v.contact_id = c.contact_id AND v.custom_field_id = ${id}::uuid AND ${holds})`);
  }
  if (query.lastReplyBy === 'customer')
    parts.push(Prisma.sql`(${LAST_CUSTOMER} IS NOT NULL AND (${LAST_REPLY} IS NULL OR ${LAST_CUSTOMER} > ${LAST_REPLY}))`);
  if (query.lastReplyBy === 'team')
    parts.push(Prisma.sql`(${LAST_REPLY} IS NOT NULL AND (${LAST_CUSTOMER} IS NULL OR ${LAST_REPLY} >= ${LAST_CUSTOMER}))`);
  const search = query.search.trim();
  if (search) {
    const pattern = likePattern(search);
    // A masked member searches numbers only by their last digits (masking-apply.ts).
    const phone = maskPhones ? maskedPhoneSearchSql(Prisma.sql`ct.phone`, search) : Prisma.sql`ct.phone ILIKE ${pattern}`;
    // Older messages: the indexed full-text match (search.ts), for terms with three letters or digits.
    const meaningful = search.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
    // While VOICE_TRANSCRIPTS_ENABLED is on, also what was said in voice notes (v1.5-a), read once for the whole list.
    // v2.4-j: while HIDE_MESSAGE_ENABLED is on, a message hidden from the team never makes a chat match, for anyone
    // (as in search.ts). Off: no filter, exactly the query main ran.
    const notHidden = hideMessagesEnabled() ? Prisma.sql`m.hidden_at IS NULL AND ` : Prisma.empty;
    const inTranscripts = voiceTranscriptsEnabled()
      ? Prisma.sql` OR c.id IN (SELECT m.conversation_id FROM message_transcripts tr
          JOIN messages m ON m.account_id = tr.account_id AND m.id = tr.message_id
          WHERE tr.account_id = app_account_id() AND ${notHidden}${transcriptSearchVector('tr')} @@ websearch_to_tsquery('simple', ${search}))`
      : Prisma.empty;
    const inMessages = meaningful >= 3
      ? Prisma.sql`OR c.id IN (SELECT m.conversation_id FROM messages m WHERE m.account_id = c.account_id
          AND ${notHidden}${messageSearchVector('m')} @@ websearch_to_tsquery('simple', ${search}))${inTranscripts}`
      : Prisma.empty;
    parts.push(Prisma.sql`(ct.name ILIKE ${pattern} OR ${phone} OR c.last_message_text ILIKE ${pattern} ${inMessages})`);
  }
  return and(parts);
}

/** `expired` (History) is every chat not in `current`: with no customer message or no message at all the window is NULL, not open. */
function sessionSql(query: InboxListQuery): Prisma.Sql {
  if (query.session === 'active' || query.session === 'current') return WINDOW_OPEN;
  if (query.session === 'expired') return Prisma.sql`(${WINDOW_OPEN}) IS NOT TRUE`;
  return TRUE;
}

/** spam-a: spam chats are in the Spam view and in no other; null (no condition) while the switch is off. */
function spamSql(query: InboxListQuery): Prisma.Sql | null {
  if (!spamProtectionEnabled()) return null;
  return query.filter === 'spam' ? Prisma.sql`c.spam_at IS NOT NULL` : Prisma.sql`c.spam_at IS NULL`;
}

/**
 * v3.0-a: archived chats are in the Archived view and in no other; null (no condition) while the switch is off. Spam wins
 * over archive: the Spam view also holds the archived ones, or a chat that is both would be in no view.
 */
function archiveSql(query: InboxListQuery): Prisma.Sql | null {
  if (!inboxArchiveEnabled() || (query.filter === 'spam' && spamProtectionEnabled())) return null;
  return query.filter === 'archived' ? archivedSql('c') : Prisma.sql`NOT ${archivedSql('c')}`;
}

/** The inbox itself: this workspace, conversations the member may see, the page's channel. */
function inboxSql(accountId: string, query: InboxListQuery): Prisma.Sql {
  const parts = [Prisma.sql`c.account_id = ${accountId}::uuid`, Prisma.raw(conversationVisibleSql('c'))];
  if (query.scope !== 'all') parts.push(Prisma.sql`c.channel = ${query.scope}`);
  const spam = spamSql(query);
  if (spam) parts.push(spam);
  const archive = archiveSql(query);
  if (archive) parts.push(archive);
  return and(parts);
}

/**
 * Leaves out the member's snoozed conversations, except in the Reminders folder (which lists them) and in Archived: an
 * archived chat is in no other view, Reminders included, so hiding it there would hide it everywhere.
 */
function snoozeSql(query: InboxListQuery): Prisma.Sql {
  return showsSnoozed(query.filter) ? TRUE : NOT_SNOOZED;
}

/** Every condition of the query, over `FROM`. */
export function listWhere(accountId: string, query: InboxListQuery, maskPhones: boolean): Prisma.Sql {
  return and([inboxSql(accountId, query), snoozeSql(query), folderSql(query.filter), narrowingSql(query, maskPhones), sessionSql(query)]);
}

// ---------------------------------------------------------------- rows

/** A01: the chosen sorts. Each has a key per chat; a chat without one comes after all that have one, newest first. */
type RankedSort = Exclude<ListOrder, 'recent' | 'window'>;
/**
 * Waiting since: the first customer message after the latest reply and, in a chat resolved in between, after it was
 * reopened (five minutes of slack: the message that reopens a chat is a little older than reopened_at). Reopened with no
 * message since: from the reopening. A chat has one exactly when it is WAITING.
 */
const WAITING_SINCE = Prisma.sql`(CASE WHEN c.status <> 'closed' THEN (SELECT COALESCE(
    min(ws.created_at) FILTER (WHERE ws.created_at > COALESCE(c.reopened_at - interval '5 minutes', '-infinity'::timestamptz)),
    CASE WHEN count(*) > 0 THEN c.reopened_at END) FROM messages ws
  WHERE ws.account_id = c.account_id AND ws.conversation_id = c.id AND ws.sender_type = 'customer'
    AND ws.created_at > COALESCE(${LAST_REPLY}, '-infinity'::timestamptz)) END)`;
/** A chat reopened before reopened_at was stored (NULL with reopened_count > 0) counts from its creation; WAITING_SINCE then ignores the resolve. */
const OPEN_SINCE = Prisma.sql`(CASE WHEN c.status <> 'closed' THEN COALESCE(c.reopened_at, c.created_at) END)`;
const SORT_KEY: Record<RankedSort, Prisma.Sql> = {
  oldest: Prisma.sql`c.last_message_at`,
  waiting: WAITING_SINCE,
  open: OPEN_SINCE,
};
const isRanked = (sort: ListOrder): sort is RankedSort => Object.hasOwn(SORT_KEY, sort);

/** A keyset position: the sort value (microseconds kept as text) and the id; `rest`: among the chats without a sort key. */
interface Cursor { s: ListOrder; at: string | null; id: string; rest?: true }

export function encodeListCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function decodeListCursor(value: string, sort: ListOrder): Cursor {
  try {
    if (value.length > 300 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (parsed.s !== sort || typeof parsed.id !== 'string' || !UUID.test(parsed.id)) throw new Error();
    if (parsed.at !== null && (typeof parsed.at !== 'string' || !STAMP.test(parsed.at))) throw new Error();
    const rest = isRanked(sort) && parsed.rest === true;
    if ((sort === 'window' || (isRanked(sort) && !rest)) && parsed.at === null) throw new Error();
    return { s: sort, at: parsed.at, id: parsed.id, ...(rest ? { rest } : {}) };
  } catch {
    throw new InboxListError('invalid_cursor');
  }
}

const SAFE_COLUMN = /^[a-z_][a-z0-9_]*$/;
const VIRTUAL = new Set(['last_customer_message_at', 'last_reply_at']);
let columnCache: { conversation: Prisma.Sql; contact: string[]; tag: string[]; spam: boolean; archive: boolean } | null = null;
const SPAM_COLUMNS = new Set(['spam_at', 'spam_reason', 'spam_cleared_at']);
const ARCHIVE_COLUMNS = new Set(['archived_at']);
/** The columns the browser may read (contracts.ts), as the conversations resource returns them. */
function columns() {
  // spam-a: the spam columns are part of a row only while the switch is on.
  const spam = spamProtectionEnabled();
  // v3.0-a: archived_at the same way.
  const archive = inboxArchiveEnabled();
  if (columnCache?.spam !== spam || columnCache.archive !== archive) {
    const names = getResource('conversations', true).read
      .filter((name) => !VIRTUAL.has(name) && SAFE_COLUMN.test(name) && (spam || !SPAM_COLUMNS.has(name))
        && (archive || !ARCHIVE_COLUMNS.has(name)));
    columnCache = {
      spam,
      archive,
      conversation: Prisma.raw(names.map((name) => `c."${name}"`).join(', ')),
      contact: getResource('contacts', true).read,
      tag: getResource('tags', true).read,
    };
  }
  return columnCache;
}

const pick = (row: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));

/** The row columns: the conversation, its computed times, its contact with tags; in the From ads view also the free window's
 * times; A01: muted and unread_for_me (the member's own) only while the chat tools are on, and sort_at in the waiting and
 * open sorts. */
const ROW_SELECT = ({ filter, sort }: InboxListQuery) => Prisma.sql`${columns().conversation},
  ${LAST_CUSTOMER} AS last_customer_message_at, ${LAST_REPLY} AS last_reply_at,
  CASE WHEN ct.id IS NULL THEN NULL ELSE to_jsonb(ct) END AS contact_json,
  (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.name, t.id), '[]'::jsonb) FROM contact_tags x
    JOIN tags t ON t.account_id = x.account_id AND t.id = x.tag_id
    WHERE x.account_id = c.account_id AND x.contact_id = c.contact_id) AS tags_json${filter === 'from-ads' && adLeadFollowupEnabled() ? Prisma.sql`, ${AD_WINDOW_COLUMNS}` : Prisma.empty}${chatToolsEnabled() ? Prisma.sql`, ${MEMBER_STATE_COLUMNS}` : Prisma.empty}${sort === 'waiting' || sort === 'open' ? Prisma.sql`, ${SORT_KEY[sort]} AS sort_at` : Prisma.empty}`;

type RawRow = Record<string, unknown> & { contact_json: Record<string, unknown> | null; tags_json: Record<string, unknown>[] | null };

/** One list row as the browser gets it. */
export type ListRow = Record<string, unknown> & { id: string };

/** Columns of the raw row that are query plumbing, not part of the list row. */
const PLUMBING = new Set(['contact_json', 'tags_json', 'cursor_at', 'cursor_rest', 'matches']);

function toListRow(raw: RawRow, maskPhones: boolean): ListRow {
  const conversation: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) if (!PLUMBING.has(key)) conversation[key] = value;
  const cols = columns();
  const contact = raw.contact_json
    ? { ...maskContactRow(pick(raw.contact_json, cols.contact), maskPhones), tags: (raw.tags_json ?? []).map((tag) => pick(tag, cols.tag)) }
    : null;
  return { ...conversation, id: String(raw.id), contact };
}

/**
 * The time limit, and JIT off, for this transaction only. The visibility subplans make the estimate of the counts large
 * enough for full JIT compilation in a big workspace: 2.3 of 2.4 s for one count of 100,000 chats, against 0.1 to 0.2 s without.
 */
async function prepare(tx: TenantTransaction, ctx: TenantContext): Promise<boolean> {
  await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true), set_config('jit', 'off', true)`;
  return loadPhoneMask(tx, ctx);
}

export interface InboxListCounts {
  /** The quick views of this inbox (snoozed conversations left out). */
  views: Record<'all' | 'open' | 'unread' | 'unassigned' | 'mine' | 'closed' | 'lifecycle-requesting' | 'lifecycle-assigned', number>;
  /** Conversations of this inbox with an open 24-hour window. */
  activeWindow: number;
  /** The current view per channel (the All view's channel tabs). */
  channels: { all: number; whatsapp: number; instagram: number; webchat?: number; messenger?: number };
  /** The current view and narrowing, without the window filter: open and closed windows. */
  windows: { active: number; expired: number };
  /** Every conversation the whole query matches (what "Select all" reaches). */
  total: number;
  /** spam-a: chats in the Spam view; only while the switch is on. */
  spam?: number;
}

export interface InboxListPage {
  conversations: ListRow[];
  nextCursor: string | null;
  counts?: InboxListCounts;
  /** Companies of this inbox's contacts, for the company filter (first page only). */
  companies?: string[];
  /** First page: the optional inbox parts that are switched on (absent when none is). */
  features?: { spam: boolean; whatsapp_block: boolean; voice_transcripts?: true; ad_chats?: true; resolve_actions?: true; close_reasons?: true; inbox_rules?: true; schedule_tools?: true; archive?: true; filters_v2?: true };
}

async function countsFor(tx: TenantTransaction, accountId: string, query: InboxListQuery, maskPhones: boolean): Promise<InboxListCounts> {
  const normal: InboxListQuery = { ...query, filter: 'all' };
  const inbox = and([inboxSql(accountId, normal), snoozeSql(normal)]);
  const [views] = await tx.$queryRaw<Record<string, number>[]>(Prisma.sql`
    SELECT count(*)::int AS "all",
      count(*) FILTER (WHERE ${folderSql('open')})::int AS "open",
      count(*) FILTER (WHERE ${folderSql('unread')})::int AS "unread",
      count(*) FILTER (WHERE ${folderSql('unassigned')})::int AS "unassigned",
      count(*) FILTER (WHERE ${folderSql('mine')})::int AS "mine",
      count(*) FILTER (WHERE c.status = 'closed')::int AS "closed",
      count(*) FILTER (WHERE ${folderSql('lifecycle-requesting')})::int AS "lifecycle-requesting",
      count(*) FILTER (WHERE ${folderSql('lifecycle-assigned')})::int AS "lifecycle-assigned",
      count(*) FILTER (WHERE ${WINDOW_OPEN})::int AS "active_window"
    FROM conversations c WHERE ${inbox}`);
  const narrowing = narrowingSql(query, maskPhones);
  // Website chat (v1.2-w3): its own count only while WEBCHAT_ENABLED is on (off: the body is unchanged).
  const withWebchat = webchatEnabled();
  // Messenger (v2.3-f): the same, with MESSENGER_ENABLED.
  const withMessenger = messengerEnabled();
  const [view] = await tx.$queryRaw<Record<string, number>[]>(Prisma.sql`
    SELECT count(*)::int AS "all",
      count(*) FILTER (WHERE c.channel = 'whatsapp')::int AS "whatsapp",
      count(*) FILTER (WHERE c.channel = 'instagram')::int AS "instagram",
      ${withWebchat ? Prisma.sql`count(*) FILTER (WHERE c.channel = 'webchat')::int AS "webchat",` : Prisma.empty}
      ${withMessenger ? Prisma.sql`count(*) FILTER (WHERE c.channel = 'messenger')::int AS "messenger",` : Prisma.empty}
      count(*) FILTER (WHERE ${narrowing})::int AS "matched",
      count(*) FILTER (WHERE ${narrowing} AND ${WINDOW_OPEN})::int AS "matched_active"
    FROM ${FROM} WHERE ${inboxSql(accountId, query)} AND ${snoozeSql(query)} AND ${folderSql(query.filter)}`);
  const { active_window: activeWindow, ...viewCounts } = views;
  const windows = { active: view.matched_active, expired: view.matched - view.matched_active };
  const [spam] = spamProtectionEnabled() ? await tx.$queryRaw<{ count: number }[]>(Prisma.sql`
    SELECT count(*)::int AS count FROM conversations c WHERE ${inboxSql(accountId, { ...query, filter: 'spam' })} AND ${NOT_SNOOZED}`) : [];
  return {
    ...(spam ? { spam: spam.count } : {}),
    views: viewCounts as InboxListCounts['views'],
    activeWindow,
    channels: { all: view.all, whatsapp: view.whatsapp, instagram: view.instagram,
      ...(withWebchat ? { webchat: view.webchat } : {}), ...(withMessenger ? { messenger: view.messenger } : {}) },
    windows,
    total: query.session === 'active' || query.session === 'current' ? windows.active : query.session === 'expired' ? windows.expired : view.matched,
  };
}

/** The counts alone (a resync refreshes them without reloading a page). */
export async function countInboxConversations(ctx: TenantContext, query: InboxListQuery): Promise<InboxListCounts> {
  return withTenant(ctx, async (tx) => countsFor(tx, ctx.accountId, query, await prepare(tx, ctx)));
}

const RECENT_ORDER = Prisma.sql`c.last_message_at DESC NULLS LAST, c.id`;

/**
 * The ids (and sort keys) of one page, `take` rows after `cursor`. Latest
 * activity first reads conversations_list_order_idx (account_id,
 * last_message_at DESC NULLS LAST, id): after a dated cursor, a range on the
 * index for the dated rows (`<= at`, the ties at `at` past the cursor's id),
 * merged with the undated rows that follow every dated one; after an undated
 * cursor, the undated rows past its id. The open-window queue sorts the few
 * conversations of the last day by their latest customer message. The other sorts: rankedIdsSql.
 */
function pageIdsSql(where: Prisma.Sql, sort: 'recent' | 'window', cursor: Cursor | null, take: number): Prisma.Sql {
  const select = (key: Prisma.Sql) => Prisma.sql`SELECT c.id, ${key} AS k FROM ${FROM}`;
  if (sort === 'window') {
    const keyset = cursor
      ? Prisma.sql`(${LAST_CUSTOMER} > ${cursor.at}::timestamptz OR (${LAST_CUSTOMER} = ${cursor.at}::timestamptz AND c.id > ${cursor.id}::uuid))`
      : TRUE;
    return Prisma.sql`${select(LAST_CUSTOMER)} WHERE ${where} AND ${keyset} ORDER BY 2 ASC, 1 LIMIT ${take}`;
  }
  const recent = select(Prisma.sql`c.last_message_at`);
  if (!cursor) return Prisma.sql`${recent} WHERE ${where} ORDER BY ${RECENT_ORDER} LIMIT ${take}`;
  if (cursor.at === null)
    return Prisma.sql`${recent} WHERE ${where} AND c.last_message_at IS NULL AND c.id > ${cursor.id}::uuid ORDER BY ${RECENT_ORDER} LIMIT ${take}`;
  return Prisma.sql`(${recent} WHERE ${where} AND c.last_message_at <= ${cursor.at}::timestamptz
        AND (c.last_message_at < ${cursor.at}::timestamptz OR c.id > ${cursor.id}::uuid)
        ORDER BY ${RECENT_ORDER} LIMIT ${take})
      UNION ALL
      (${recent} WHERE ${where} AND c.last_message_at IS NULL ORDER BY ${RECENT_ORDER} LIMIT ${take})
      ORDER BY k DESC NULLS LAST, id LIMIT ${take}`;
}

const RANKED_ORDER = Prisma.sql`page.rest, CASE WHEN NOT page.rest THEN page.k END, page.k DESC NULLS LAST, page.id`;

/**
 * A01: a page of a chosen sort: the chats with a sort key, oldest first, then (only when they do not fill the page) the
 * rest, newest first. 'oldest' reads conversations_list_order_idx backwards; the other keys are worked out for every
 * matching chat (once each: OFFSET 0) and sorted.
 */
function rankedIdsSql(where: Prisma.Sql, sort: RankedSort, cursor: Cursor | null, take: number): Prisma.Sql {
  const key = SORT_KEY[sort];
  const rest = (from: Cursor | null, gate: Prisma.Sql) =>
    Prisma.sql`SELECT r.id, r.k, true AS rest FROM (${pageIdsSql(Prisma.sql`${where} AND ${key} IS NULL${gate}`, 'recent', from, take)}) r`;
  if (cursor?.rest) return rest(cursor, Prisma.empty);
  const after = cursor
    ? Prisma.sql`AND x.k >= ${cursor.at}::timestamptz AND (x.k > ${cursor.at}::timestamptz OR x.id > ${cursor.id}::uuid)`
    : Prisma.empty;
  return Prisma.sql`WITH ranked AS MATERIALIZED (
      SELECT x.id, x.k FROM (SELECT c.id, ${key} AS k FROM ${FROM} WHERE ${where}${sort === 'oldest' ? Prisma.empty : Prisma.sql` OFFSET 0`}) x
      WHERE x.k IS NOT NULL ${after} ORDER BY x.k ASC NULLS FIRST, x.id LIMIT ${take})
    SELECT page.id, page.k, page.rest FROM (SELECT id, k, false AS rest FROM ranked
      UNION ALL ${rest(null, Prisma.sql` AND (SELECT count(*) FROM ranked) < ${take}`)}) page
    ORDER BY ${RANKED_ORDER} LIMIT ${take}`;
}

/**
 * One page of the list. The first page (no cursor) also carries the counts and
 * the company choices.
 */
export async function listInboxConversations(
  ctx: TenantContext,
  query: InboxListQuery,
  page: { cursor?: string | null; limit?: number } = {},
): Promise<InboxListPage> {
  const sort = listOrder(query);
  const cursor = page.cursor ? decodeListCursor(page.cursor, sort) : null;
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? INBOX_PAGE_SIZE), 1), MAX_INBOX_PAGE_SIZE);
  return withTenant(ctx, async (tx) => {
    const maskPhones = await prepare(tx, ctx);
    const where = listWhere(ctx.accountId, query, maskPhones);
    const ranked = isRanked(sort);
    const order = sort === 'window' ? Prisma.sql`page.k ASC, page.id`
      : ranked ? RANKED_ORDER : Prisma.sql`page.k DESC NULLS LAST, page.id`;
    const raw = await tx.$queryRaw<(RawRow & { cursor_at: string | null; cursor_rest?: boolean })[]>(Prisma.sql`
      WITH page AS MATERIALIZED (${ranked ? rankedIdsSql(where, sort, cursor, limit + 1) : pageIdsSql(where, sort, cursor, limit + 1)})
      SELECT ${ROW_SELECT(query)}, to_char(page.k AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at${ranked ? Prisma.sql`, page.rest AS cursor_rest` : Prisma.empty}
      FROM page JOIN conversations c ON c.account_id = ${ctx.accountId}::uuid AND c.id = page.id
      LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
      ORDER BY ${order}`);
    const more = raw.length > limit;
    const rows = more ? raw.slice(0, limit) : raw;
    const last = rows[rows.length - 1];
    const result: InboxListPage = {
      conversations: rows.map((row) => toListRow(row, maskPhones)),
      nextCursor: more && last ? encodeListCursor({ s: sort, at: last.cursor_at, id: String(last.id), ...(last.cursor_rest ? { rest: true } : {}) }) : null,
    };
    if (!cursor) {
      result.counts = await countsFor(tx, ctx.accountId, query, maskPhones);
      const companies = await tx.$queryRaw<{ company: string }[]>(Prisma.sql`
        SELECT DISTINCT btrim(ct.company) AS company FROM ${FROM}
        WHERE ${inboxSql(ctx.accountId, query)} AND btrim(ct.company) <> ''
        ORDER BY 1 LIMIT 200`);
      result.companies = companies.map((row) => row.company);
      const features = { spam: spamProtectionEnabled(), whatsapp_block: whatsappBlockEnabled(),
        ...(voiceTranscriptsEnabled() ? { voice_transcripts: true as const } : {}),
        ...(adLeadFollowupEnabled() ? { ad_chats: true as const } : {}),
        // v3.0-a: a resolve has follow-ups (use POST /api/conversations/{id}/resolve), and chats can be archived.
        // A04: the resolve route also takes the closing reason, and /api/inbox/close-reasons has the list and the mode.
        ...(resolveHandbackEnabled() || resolveSummaryEnabled() || closeToolsEnabled() ? { resolve_actions: true as const } : {}),
        ...(closeToolsEnabled() ? { close_reasons: true as const } : {}),
        // A04: labels can be topics, and /api/inbox/rules exists.
        ...(inboxRulesEnabled() ? { inbox_rules: true as const } : {}),
        // A04: scheduled replies can be paused and repeated, reminders can be about one message and come by email.
        ...(scheduleToolsEnabled() ? { schedule_tools: true as const } : {}),
        ...(inboxArchiveEnabled() ? { archive: true as const } : {}),
        ...(inboxFiltersV2Enabled() ? { filters_v2: true as const } : {}) };
      if (features.spam || features.whatsapp_block || voiceTranscriptsEnabled() || adLeadFollowupEnabled() || features.resolve_actions || inboxRulesEnabled() || scheduleToolsEnabled() || features.archive || features.filters_v2) result.features = features;
    }
    return result;
  });
}

export interface InboxListChanges {
  /** Rows that match the query now, in list shape. */
  conversations: ListRow[];
  /** Ids looked at that do not match (or are gone, or hidden from the member): drop them from the list. */
  removedIds: string[];
  /** More rows changed than one resync returns: reload the first page instead. */
  overflow: boolean;
}

/**
 * Which of some conversations match the query now: by id (a realtime event
 * named them) or every one changed since a time (a resync). Matching rows come
 * back whole; the rest only as ids to drop.
 */
export async function matchInboxConversations(
  ctx: TenantContext,
  query: InboxListQuery,
  target: { ids: string[] } | { since: string },
): Promise<InboxListChanges> {
  let pickRows: Prisma.Sql;
  let limit: number;
  let wanted: string[] = [];
  if ('ids' in target) {
    wanted = [...new Set(target.ids.map((id) => id.toLowerCase()))];
    if (!wanted.length || wanted.length > MAX_LOOKUP_IDS || !wanted.every((id) => UUID.test(id))) throw new InboxListError('invalid_request');
    pickRows = Prisma.sql`c.id = ANY(${wanted}::uuid[])`;
    limit = wanted.length;
  } else {
    if (!STAMP.test(target.since) && Number.isNaN(Date.parse(target.since))) throw new InboxListError('invalid_request');
    pickRows = Prisma.sql`c.updated_at >= ${new Date(target.since)}`;
    limit = MAX_CHANGED_ROWS;
  }
  return withTenant(ctx, async (tx) => {
    const maskPhones = await prepare(tx, ctx);
    const spam = spamSql(query);
    const archive = archiveSql(query);
    const matches = and([snoozeSql(query), folderSql(query.filter), narrowingSql(query, maskPhones), sessionSql(query),
      query.scope === 'all' ? TRUE : Prisma.sql`c.channel = ${query.scope}`, ...(spam ? [spam] : []), ...(archive ? [archive] : [])]);
    const raw = await tx.$queryRaw<(RawRow & { matches: boolean })[]>(Prisma.sql`
      SELECT ${ROW_SELECT(query)}, (${matches}) AS matches FROM ${FROM}
      WHERE c.account_id = ${ctx.accountId}::uuid AND ${Prisma.raw(conversationVisibleSql('c'))} AND ${pickRows}
      ORDER BY c.updated_at DESC, c.id LIMIT ${limit + 1}`);
    const overflow = raw.length > limit;
    const rows = overflow ? raw.slice(0, limit) : raw;
    const found = new Set(rows.map((row) => String(row.id)));
    return {
      conversations: rows.filter((row) => row.matches).map((row) => toListRow(row, maskPhones)),
      removedIds: [...rows.filter((row) => !row.matches).map((row) => String(row.id)), ...wanted.filter((id) => !found.has(id))],
      overflow,
    };
  });
}

/**
 * The ids of the conversations the query matches, in list order, at most
 * `cap + 1` (so the caller can tell the cap was passed). Bulk actions on
 * "every conversation matching" start here.
 */
export async function matchingConversationIds(tx: TenantTransaction, ctx: TenantContext, query: InboxListQuery, cap: number): Promise<string[]> {
  const maskPhones = await prepare(tx, ctx);
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT c.id::text AS id FROM ${FROM} WHERE ${listWhere(ctx.accountId, query, maskPhones)}
    ORDER BY c.last_message_at DESC NULLS LAST, c.id LIMIT ${cap + 1}`);
  return rows.map((row) => row.id);
}
