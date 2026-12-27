import type { Conversation } from '@/types';
import { getSessionWindow } from './session';
import { lifecycleOf } from './lifecycle-view';
export type InboxFilter =
  | Conversation['status']
  | 'all'
  | 'unread'
  | 'waiting'
  | 'unassigned'
  | 'my-team'
  | 'expiring-soon'
  | `lifecycle-${'bot' | 'requesting' | 'assigned' | 'resolved'}`
  /** Stage 5 folders: assigned to me, my favourites, my pending reminders and snoozes, one label. */
  | 'mine'
  | 'favourites'
  | 'reminders'
  /** Conversations whose latest agent or bot message failed (GET /api/inbox/failed). */
  | 'failed'
  /** spam-a: WhatsApp chats marked as spam, by a person or a rule; in no other view. Empty while the switch is off. */
  | 'spam'
  /** ie-d: WhatsApp chats that came from an ad or post. Empty while AD_LEAD_FOLLOWUP_ENABLED is off. */
  | 'from-ads'
  /** v3.0-a: resolved chats a member archived; in no other view. Empty while INBOX_ARCHIVE_ENABLED is off. */
  | 'archived'
  /** v3.0-b: chats whose contact is blocked in the app; they stay in the other views. Empty while INBOX_FILTERS_V2_ENABLED is off. */
  | 'blocked'
  | `label-${string}`;
const FILTERS: InboxFilter[] = [
  'all',
  'unread',
  'open',
  'closed',
  'waiting',
  'unassigned',
  'my-team',
  'expiring-soon',
  'lifecycle-bot',
  'lifecycle-requesting',
  'lifecycle-assigned',
  'lifecycle-resolved',
  'mine',
  'favourites',
  'reminders',
  'failed',
  'spam',
  'from-ads',
  'archived',
  'blocked',
];
/** Open, as the UI shows it: 'open', plus legacy rows stored as 'pending'. */
export function isOpenStatus(status: string | null | undefined): boolean {
  return status === 'open' || status === 'pending';
}
const LABEL_FILTER = /^label-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export function parseInboxFilter(value: string | null): InboxFilter {
  if (value && LABEL_FILTER.test(value)) return value.toLowerCase() as InboxFilter;
  // "Pending" is never shown: an old ?filter=pending link opens Open, which includes those rows.
  if (value === 'pending') return 'open';
  return FILTERS.includes(value as InboxFilter)
    ? (value as InboxFilter)
    : 'all';
}
/** The label id of a `label-<id>` folder filter, else null. */
export function labelOfFilter(filter: InboxFilter): string | null {
  return LABEL_FILTER.exec(filter)?.[1]?.toLowerCase() ?? null;
}
/** The folder filter of one label. */
export function labelFilter(labelId: string): InboxFilter {
  return `label-${labelId.toLowerCase()}`;
}
/**
 * What the Stage 5 folder filters read, loaded by the inbox (all optional: a
 * folder whose data is not loaded matches nothing).
 */
export interface FolderContext {
  /** The signed-in member, for 'mine'. */
  userId?: string | null;
  /** The member's favourite conversation ids. */
  favouriteIds?: ReadonlySet<string>;
  /** Conversations with one of the member's pending reminders or snoozes. */
  reminderIds?: ReadonlySet<string>;
  /** Label ids per conversation id. */
  labelsByConversation?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Conversations whose latest agent or bot message failed, for 'failed'. */
  failedIds?: ReadonlySet<string>;
  /** spam-a: the switch is on (the list reports features.spam). Off, a chat's spam_at means nothing. */
  spamOn?: boolean;
  /** v3.0-a: the switch is on (the list reports features.archive). Off, a chat's archived_at means nothing. */
  archiveOn?: boolean;
}
type QueueConversation = Pick<
  Conversation,
  'status' | 'unread_count' | 'assigned_agent_id' | 'last_customer_message_at'
> & { unread_for_me?: boolean; id?: string; last_reply_at?: string | null; lifecycle_state?: string | null; spam_at?: string | null; ad_referral_at?: string | null; archived_at?: string | null; resolved_at?: string | null; contact_blocked?: boolean };
/** v3.0-a: archived, and not reopened or resolved again since (resolve-flags.ts archivedSql is the same rule in SQL). */
export function isArchived(c: { status?: string | null; archived_at?: string | null; resolved_at?: string | null }): boolean {
  return !!c.archived_at && c.status === 'closed' && (!c.resolved_at || Date.parse(c.archived_at) >= Date.parse(c.resolved_at));
}
/**
 * The two folders that keep the member's own snoozed chats: Reminders lists them, and an archived chat is in no other
 * view. Every other view leaves them out until they wake (the server list and the browser follow the same rule).
 */
export const showsSnoozed = (filter: string | null | undefined): boolean => filter === 'reminders' || filter === 'archived';
/** The loaded chats this folder lists: without the pending snoozes, except the open chat, which stays visible. */
export function withoutSnoozed<T extends { id: string }>(
  conversations: T[],
  filter: string,
  reminders: readonly { conversation_id: string; kind: string; remind_at: string }[],
  now: number,
  activeId?: string
): T[] {
  if (showsSnoozed(filter)) return conversations;
  const hidden = new Set(reminders.filter((r) => r.kind === 'snooze' && Date.parse(r.remind_at) > now).map((r) => r.conversation_id));
  return hidden.size === 0 ? conversations : conversations.filter((c) => !hidden.has(c.id) || c.id === activeId);
}
export function matchesInboxFilter(
  c: QueueConversation,
  filter: InboxFilter,
  now: number,
  /** Members of the caller's teams (caller included), for 'my-team'. */
  teamMemberIds?: ReadonlySet<string>,
  folders?: FolderContext
): boolean {
  if (filter === 'spam') return !!folders?.spamOn && !!c.spam_at;
  if (folders?.spamOn && c.spam_at) return false;
  if (filter === 'archived') return !!folders?.archiveOn && isArchived(c);
  if (folders?.archiveOn && isArchived(c)) return false;
  if (filter === 'from-ads') return !!c.ad_referral_at;
  if (filter === 'blocked') return !!c.contact_blocked;
  if (filter === 'mine')
    return c.status !== 'closed' && !!folders?.userId && c.assigned_agent_id === folders.userId;
  if (filter === 'favourites') return !!c.id && !!folders?.favouriteIds?.has(c.id);
  if (filter === 'reminders') return !!c.id && !!folders?.reminderIds?.has(c.id);
  if (filter === 'failed') return !!c.id && !!folders?.failedIds?.has(c.id);
  const label = labelOfFilter(filter);
  if (label) return !!c.id && !!folders?.labelsByConversation?.get(c.id)?.has(label);
  const inbound = Date.parse(c.last_customer_message_at ?? '');
  const reply = Date.parse(c.last_reply_at ?? '');
  const waiting =
    c.status !== 'closed' &&
    Number.isFinite(inbound) &&
    (!Number.isFinite(reply) || inbound > reply);
  if (filter === 'waiting') return waiting;
  if (filter === 'my-team')
    return !!c.assigned_agent_id && !!teamMemberIds?.has(c.assigned_agent_id);
  if (filter === 'unassigned')
    return c.status !== 'closed' && !c.assigned_agent_id;
  if (filter === 'expiring-soon') {
    const window = getSessionWindow(c.last_customer_message_at, now);
    return waiting && window.active && window.remainingMs <= 2 * 60 * 60 * 1000;
  }
  // A01: a row carries unread_for_me only while the chat tools are on.
  if (filter === 'unread') return c.unread_count > 0 || c.unread_for_me === true;
  if (filter.startsWith('lifecycle-'))
    return `lifecycle-${lifecycleOf(c)}` === filter;
  // Open includes legacy rows still stored as 'pending' (the UI never shows that status).
  if (filter === 'open' || filter === 'pending') return isOpenStatus(c.status);
  return filter === 'all' || c.status === filter;
}

/**
 * The inbox's Agent filter (team management): one member, either the chats
 * assigned to them now, or every chat they handled (assigned now, or listed by
 * GET /api/inbox/handled-by: assigned at any time, resolved, or a message they
 * sent). Null shows every agent's chats.
 */
export interface AgentFilter {
  memberId: string;
  mode: 'assigned' | 'handled';
}

// ---------------------------------------------------------------- server-side list query (batch 7)
//
// Everything the conversation list filters by, as one value the browser sends
// to GET /api/inbox/conversations (as query parameters) and to the bulk route.
// The server turns it into SQL (conversation-list.ts); the browser only keeps
// the rows of the pages it loaded.

export type ListConsent = 'any' | 'opted_in' | 'opted_out' | 'none';
/** 'current': the open windows, newest message first ('active' puts the window that closes next first). */
export type ListSession = 'all' | 'active' | 'current' | 'expired';
/** A channel with an inbox page of its own. */
export type ListScopeChannel = 'whatsapp' | 'instagram';
/** A channel the All view can narrow to (website chat and Messenger: only while WEBCHAT_ENABLED or MESSENGER_ENABLED is on). */
export type ListChannel = ListScopeChannel | 'webchat' | 'messenger';

/** v3.0-b: who wrote last (a template or a failed message is not a team reply, as in the Waiting view). */
export type ListLastBy = 'customer' | 'team';
export type ListCustomFieldOp = 'is' | 'contains' | 'set';
/** v3.0-b: one condition on a contact custom field; `value` is '' for 'set' (has a value). */
export type ListCustomField = { id: string; op: ListCustomFieldOp; value: string };

/**
 * A01 (INBOX_CHAT_TOOLS_ENABLED): the member's order of the list. 'waiting': the customer who has waited longest for a
 * reply first (since their first unanswered message); 'open': the chat open longest first (since it started or was
 * reopened). A sort never leaves a chat out: after those come the other chats, newest first.
 */
export const LIST_SORTS = ['newest', 'oldest', 'waiting', 'open'] as const;
export type ListSort = (typeof LIST_SORTS)[number];
export const isListSort = (value: unknown): value is ListSort => (LIST_SORTS as readonly unknown[]).includes(value);

export interface InboxListQuery {
  /** The inbox page: one channel, or 'all' (the All view). */
  scope: 'all' | ListScopeChannel;
  /** The view or folder (the `?filter=` URL value). */
  filter: InboxFilter;
  /** The All view's channel tab; null for every channel. */
  channel: ListChannel | null;
  /** A WhatsApp number id, 'none' for conversations without one, or null. */
  numberId: string | null;
  /** An Instagram account id, 'none' for Instagram conversations without one, or null. */
  instagramAccountId: string | null;
  /** v2.3-f: a Facebook Page (messenger_pages.id); absent for every Page. */
  messengerPageId?: string;
  agent: AgentFilter | null;
  /** Contact tags, OR-matched. */
  tagIds: string[];
  /** Exact (trimmed) contact company. */
  company: string | null;
  consent: ListConsent;
  /** Name, number, last message, or any message text. */
  search: string;
  session: ListSession;
  /** v3.0-b: first day of the last message (YYYY-MM-DD in the workspace time zone), or null. */
  lastFrom: string | null;
  /** v3.0-b: last day of the last message, that day included, or null. */
  lastTo: string | null;
  /** v3.0-b: contacts sent any campaign ('any') or one campaign (its id), or null. */
  campaign: 'any' | string | null;
  customField: ListCustomField | null;
  lastReplyBy: ListLastBy | null;
  /** A01: absent for the usual order (newest). */
  sort?: ListSort;
}

/** The order of the rows: the chosen sort, else the open-window queue (closing soonest first), else newest first. */
export type ListOrder = 'recent' | 'window' | Exclude<ListSort, 'newest'>;
export function listOrder(query: Pick<InboxListQuery, 'session' | 'sort'>): ListOrder {
  if (query.sort && query.sort !== 'newest') return query.sort;
  return query.session === 'active' ? 'window' : 'recent';
}

/**
 * The session the list asks for. All chats leaves out the old ones (`current`; they are in History), but only while
 * nothing narrows it: a search, a filter or a saved view looks through every chat, or it would hide the older matches.
 * The channel switch alone keeps All as it is.
 */
export function listSession(query: InboxListQuery, savedView: boolean): ListSession {
  const narrowed = query.filter !== 'all' || savedView || !!query.numberId || !!query.instagramAccountId || !!query.messengerPageId || !!query.agent
    || query.tagIds.length > 0 || query.company !== null || query.consent !== 'any' || !!query.search.trim()
    || !!query.lastFrom || !!query.lastTo || !!query.campaign || !!query.customField || !!query.lastReplyBy;
  return query.session === 'all' && !narrowed ? 'current' : query.session;
}

export const MAX_LIST_TAGS = 50;
export const MAX_LIST_TEXT = 200;
const LIST_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNELS: readonly string[] = ['whatsapp', 'instagram'];
const CONSENTS: readonly string[] = ['any', 'opted_in', 'opted_out', 'none'];
const SESSIONS: readonly string[] = ['all', 'active', 'current', 'expired'];

/** A real calendar day written YYYY-MM-DD, else null. */
export function parseListDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(at.getTime()) && at.getUTCFullYear() > 0 && at.toISOString().slice(0, 10) === value ? value : null;
}
/** Both ends of a last message range, swapped when they are the wrong way round. */
export function parseListDateRange(from: unknown, to: unknown): { lastFrom: string | null; lastTo: string | null } {
  const a = parseListDate(from), b = parseListDate(to);
  return a && b && a > b ? { lastFrom: b, lastTo: a } : { lastFrom: a, lastTo: b };
}
/** 'any', a campaign id, or null. */
export function parseListCampaign(value: unknown): 'any' | string | null {
  if (value === 'any') return 'any';
  return typeof value === 'string' && LIST_UUID.test(value) ? value.toLowerCase() : null;
}
/** One custom field condition; null without a field id, or without a text to compare with. */
export function parseListCustomField(id: unknown, op: unknown, value: unknown): ListCustomField | null {
  if (typeof id !== 'string' || !LIST_UUID.test(id)) return null;
  if (op === 'set') return { id: id.toLowerCase(), op: 'set', value: '' };
  const text = typeof value === 'string' ? value.trim().slice(0, MAX_LIST_TEXT) : '';
  return text ? { id: id.toLowerCase(), op: op === 'contains' ? 'contains' : 'is', value: text } : null;
}
export function parseListLastBy(value: unknown): ListLastBy | null {
  return value === 'customer' || value === 'team' ? value : null;
}

/** The v3.0-b list parameters. A server with the switch off ignores them, so a bulk action must refuse them (bulk-actions.ts). */
export const LIST_V2_PARAMS = ['lm_from', 'lm_to', 'campaign', 'cf', 'cf_op', 'cf_v', 'last_by'] as const;
export function hasV2ListParams(params: URLSearchParams): boolean {
  return params.get('filter') === 'blocked' || LIST_V2_PARAMS.some((name) => params.has(name));
}

/** The query as URL parameters (defaults left out, so equal queries give equal strings). */
export function listQueryParams(query: InboxListQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.scope !== 'all') params.set('scope', query.scope);
  if (query.filter !== 'all') params.set('filter', query.filter);
  if (query.channel) params.set('channel', query.channel);
  if (query.numberId) params.set('number', query.numberId);
  if (query.instagramAccountId) params.set('ig_account', query.instagramAccountId);
  if (query.messengerPageId) params.set('messenger_page', query.messengerPageId);
  if (query.agent) {
    params.set('agent', query.agent.memberId);
    params.set('agentMode', query.agent.mode);
  }
  if (query.tagIds.length) params.set('tags', [...query.tagIds].sort().join(','));
  if (query.company !== null) params.set('company', query.company);
  if (query.consent !== 'any') params.set('consent', query.consent);
  if (query.search.trim()) params.set('q', query.search.trim());
  if (query.session !== 'all') params.set('session', query.session);
  if (query.lastFrom) params.set('lm_from', query.lastFrom);
  if (query.lastTo) params.set('lm_to', query.lastTo);
  if (query.campaign) params.set('campaign', query.campaign);
  if (query.customField) {
    params.set('cf', query.customField.id);
    if (query.customField.op !== 'is') params.set('cf_op', query.customField.op);
    if (query.customField.value) params.set('cf_v', query.customField.value);
  }
  if (query.lastReplyBy) params.set('last_by', query.lastReplyBy);
  if (query.sort && query.sort !== 'newest') params.set('sort', query.sort);
  return params;
}

/**
 * The query from URL parameters. Lenient like parseInboxFilter: an unknown or
 * malformed value is left at its default, never passed on. `channel=webchat` is kept only when the
 * caller passes `webchat: webchatEnabled()` (v1.2-w3), and `channel=messenger` with `messenger: messengerEnabled()`; `scope` is never one of them.
 * The v3.0-b parameters are read only when the caller passes `filtersV2: inboxFiltersV2Enabled()`, and `sort` (A01) only
 * with `chatTools: chatToolsEnabled()`.
 */
export function parseListQuery(params: URLSearchParams, opts?: { webchat?: boolean; messenger?: boolean; filtersV2?: boolean; chatTools?: boolean }): InboxListQuery {
  const v2 = opts?.filtersV2 === true;
  const channels = [...CHANNELS, ...(opts?.webchat ? ['webchat'] : []), ...(opts?.messenger ? ['messenger'] : [])];
  const pick = <T extends string>(value: string | null, allowed: readonly string[], fallback: T): T =>
    value !== null && allowed.includes(value) ? (value as T) : fallback;
  const number = params.get('number');
  const igAccount = params.get('ig_account');
  const messengerPage = params.get('messenger_page');
  const agent = params.get('agent');
  const company = params.get('company');
  const sort = opts?.chatTools ? params.get('sort') : null;
  return {
    scope: pick(params.get('scope'), CHANNELS, 'all'),
    filter: parseInboxFilter(params.get('filter')),
    channel: channels.includes(params.get('channel') ?? '') ? (params.get('channel') as ListChannel) : null,
    numberId: number === 'none' ? 'none' : number && LIST_UUID.test(number) ? number.toLowerCase() : null,
    instagramAccountId: igAccount === 'none' ? 'none' : igAccount && LIST_UUID.test(igAccount) ? igAccount.toLowerCase() : null,
    // Read whatever the switch says: a Page left out would widen the list, and a bulk action, to every channel.
    ...(messengerPage && LIST_UUID.test(messengerPage) ? { messengerPageId: messengerPage.toLowerCase() } : {}),
    agent: agent && LIST_UUID.test(agent)
      ? { memberId: agent.toLowerCase(), mode: params.get('agentMode') === 'handled' ? 'handled' : 'assigned' }
      : null,
    tagIds: [...new Set((params.get('tags') ?? '').split(',').filter((id) => LIST_UUID.test(id)).map((id) => id.toLowerCase()))]
      .slice(0, MAX_LIST_TAGS),
    company: company !== null && company.trim() ? company.trim().slice(0, MAX_LIST_TEXT) : null,
    consent: pick(params.get('consent'), CONSENTS, 'any'),
    search: (params.get('q') ?? '').trim().slice(0, MAX_LIST_TEXT),
    session: pick(params.get('session'), SESSIONS, 'all'),
    ...(v2 ? parseListDateRange(params.get('lm_from'), params.get('lm_to')) : { lastFrom: null, lastTo: null }),
    campaign: v2 ? parseListCampaign(params.get('campaign')) : null,
    customField: v2 ? parseListCustomField(params.get('cf'), params.get('cf_op'), params.get('cf_v')) : null,
    lastReplyBy: v2 ? parseListLastBy(params.get('last_by')) : null,
    ...(isListSort(sort) && sort !== 'newest' ? { sort } : {}),
  };
}

export function matchesAgentFilter(
  c: { id?: string; assigned_agent_id?: string | null },
  agent: AgentFilter | null,
  /** The ids handled-by returned; while loading, only the current assignee matches. */
  handledIds?: ReadonlySet<string> | null
): boolean {
  if (!agent) return true;
  if (c.assigned_agent_id === agent.memberId) return true;
  return agent.mode === 'handled' && !!c.id && !!handledIds?.has(c.id);
}
