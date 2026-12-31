// Which inbox a page shows (Stage 1 channel separation) and where an inbox
// URL should send the user. Pure, so the inbox client and the server pages
// share one rule set.
//
// /whatsapp/inbox and /instagram/inbox list one channel each; /inbox is the
// All view while both channels are enabled. An old /inbox link (bookmarks,
// notification deep links) goes to the one enabled channel's inbox, and a
// ?c=<id> link to a conversation of another channel goes to that
// conversation's inbox, so every old link still opens its conversation.
import { isChannel } from '@/lib/channels/capabilities';
import { ALL_INBOXES_PATH, channelPath } from '@/lib/channels/routes';
import type { WorkspaceChannel, WorkspaceChannels } from '@/lib/channels/workspace';
import type { Channel, ConversationChannel } from '@/types';

/** The inbox a page shows: one channel, or every channel (the All view). */
export type InboxScope = Channel | 'all';

/**
 * A conversation's channel; rows without one (from before Instagram) are WhatsApp. Website chat (v1.2-w3) and
 * Messenger (v2.3-f) have no channel inbox of their own: they are listed only in the All view.
 */
export function conversationChannelOf(conversation: { channel?: string | null } | null | undefined): ConversationChannel {
  const channel = conversation?.channel;
  return channel === 'instagram' || channel === 'webchat' || channel === 'messenger' ? channel : 'whatsapp';
}

/** Whether a conversation belongs in an inbox of this scope (a web chat: the All view only). */
export function inScope(scope: InboxScope, conversation: { channel?: string | null } | null | undefined): boolean {
  return scope === 'all' || conversationChannelOf(conversation) === scope;
}

/** Whether the workspace has chats that only the All view lists (website chat, Messenger): Inbox then opens it, even with one channel. */
export function allViewInUse(channels: Pick<WorkspaceChannels, 'webchat' | 'messenger'> | null | undefined): boolean {
  return channels?.webchat?.inUse === true || channels?.messenger?.inUse === true;
}

/** The inbox page's own path. */
export function inboxPath(scope: InboxScope): string {
  return scope === 'all' ? ALL_INBOXES_PATH : channelPath(scope, 'inbox');
}

const withSearch = (path: string, search: URLSearchParams) => {
  const query = search.toString();
  return query ? `${path}?${query}` : path;
};

/**
 * Where a conversation opens from outside its channel's inbox: its channel's
 * inbox while that channel is enabled, else the All view (which lists every
 * channel and does not redirect a conversation whose channel is off).
 */
export function conversationInboxPath(channel: ConversationChannel, enabled: readonly Channel[], conversationId: string): string {
  return isChannel(channel) && enabled.includes(channel)
    ? channelPath(channel, 'inbox', conversationId)
    : `${ALL_INBOXES_PATH}?c=${encodeURIComponent(conversationId)}`;
}

/**
 * The redirect for an inbox URL, or null to render it. `conversationChannel`
 * is the channel of the ?c= conversation, or null when there is none or it
 * is not in this workspace. Other query values (filter=...) are kept.
 *
 * - /inbox: with exactly one channel enabled, that channel's inbox (a ?c=
 *   conversation on a channel that is off stays in the All view, which lists
 *   it); with both enabled, the All view stays.
 * - /{channel}/inbox?c= of a conversation on the other channel: that
 *   conversation's inbox (see conversationInboxPath).
 * - Website chat (v1.2-w3) and Messenger (v2.3-f): while `allViewInUse`, /inbox stays the All view (their chats are
 *   listed only there), and such a chat's ?c= in a channel inbox goes to the All view.
 */
export function inboxRedirectTarget(input: {
  scope: InboxScope;
  enabled: readonly Channel[];
  conversationChannel: ConversationChannel | null;
  search: URLSearchParams;
  allViewInUse?: boolean;
}): string | null {
  const { scope, enabled, conversationChannel, search } = input;
  if (scope === 'all') {
    if (input.allViewInUse || conversationChannel === 'webchat' || conversationChannel === 'messenger') return null;
    if (enabled.length !== 1) return null;
    const only = enabled[0];
    if (conversationChannel && conversationChannel !== only) return null;
    return withSearch(inboxPath(only), search);
  }
  if (!conversationChannel || conversationChannel === scope) return null;
  const target = isChannel(conversationChannel) && enabled.includes(conversationChannel)
    ? inboxPath(conversationChannel) : ALL_INBOXES_PATH;
  return withSearch(target, search);
}

/**
 * The slim channel banners (ChannelStatusBanner) an inbox shows, beside its
 * own detailed ones. Each channel's banners show only in its own inbox:
 * - WhatsApp inbox: "needs attention" unless the "not connected" banner shows
 *   (which already covers a workspace with no connected number).
 * - Instagram inbox: "connect your account" with the routing hint, and "needs
 *   attention" unless a per-account reconnect banner shows.
 * - All view: any channel that needs attention.
 */
export function channelStatusBanners(
  scope: InboxScope,
  channels: Record<Channel, WorkspaceChannel> | undefined,
  shown: { whatsappBannerShown: boolean; instagramBannersShown: boolean },
): WorkspaceChannel[] {
  if (!channels) return [];
  if (scope === 'all') return [channels.whatsapp, channels.instagram].filter((c) => c.state === 'attention');
  const state = channels[scope];
  if (scope === 'whatsapp')
    return state.state === 'attention' && !shown.whatsappBannerShown ? [state] : [];
  if (state.state === 'setup') return [state];
  return state.state === 'attention' && !shown.instagramBannersShown ? [state] : [];
}

// ---------------------------------------------------------------- agent visibility (Stage 5)
//
// With workspace_inbox_settings.agent_visibility = 'assigned_or_team' an agent
// (or viewer) sees and acts on only the conversations assigned to them, to a
// member of one of their teams, or to nobody. With 'assigned' (v3.2-b) the
// team part counts only for the teams they lead (team_members.is_lead, for a
// member whose stored role is agent: a lead who becomes a viewer leads nobody).
// Owners and admins see every conversation, and the default 'all' changes nothing. Tenancy stays in RLS;
// this per-member rule is applied in application queries, always through
// conversationVisibleSql below, by the CRM resource reads (list, thread, the
// send route's lookup), message search, the event stream, labels and
// favourites. The predicate reads the role and member from the tenant
// transaction's own settings (withTenant sets app.account_role and
// app.user_id from the live session), so it takes no parameters. A member with
// a custom role is judged at their chats level (SESSION_ROLE_SQL), whatever
// part of the app asks.

/** Roles the visibility setting can restrict; owners and admins always see everything. */
export const VISIBILITY_RESTRICTED_ROLES = ['agent', 'viewer'] as const;

/** Whether a member of this role may be limited by agent_visibility. */
export function visibilityRestricted(role: string | null | undefined): boolean {
  return (VISIBILITY_RESTRICTED_ROLES as readonly string[]).includes(role ?? '');
}

/** SQL: the member of the current tenant transaction. */
export const SESSION_USER_SQL = 'app_user_id()';
/**
 * SQL: the role that decides which chats the member of the current tenant transaction sees (no role, as on the worker,
 * is an owner). With a custom role (v3.2-a) app.account_role is the level of the request's own area, so Manage in
 * reports would show every chat: the chats level counts instead (admin, or the stored role, which is made from it).
 * The subquery names no outer row, so PostgreSQL runs it at most once per use in a query, never per row.
 */
export const SESSION_ROLE_SQL = `(CASE WHEN COALESCE(current_setting('app.account_role', true), '') = '' THEN 'owner'
  ELSE COALESCE((SELECT CASE WHEN srl.base_role = 'admin' AND srl.access->>'chats' = 'admin' THEN 'admin' ELSE srm.role END
    FROM account_memberships srm LEFT JOIN account_roles srl ON srl.account_id = srm.account_id AND srl.id = srm.custom_role_id
    WHERE srm.account_id = app_account_id() AND srm.user_id = app_user_id() AND srm.custom_role_id IS NOT NULL),
    current_setting('app.account_role', true)) END)`;

/** SQL boolean: the member of the current tenant transaction has a custom role (v3.2-a). Names no outer row. */
export const CUSTOM_MEMBER_SQL = `EXISTS (SELECT 1 FROM account_memberships cmm
  WHERE cmm.account_id = app_account_id() AND cmm.user_id = app_user_id() AND cmm.custom_role_id IS NOT NULL)`;

/** SQL boolean: agents of this workspace see only their own and unassigned chats, leads their team's too (v3.2-b). Names no outer row. */
export const OWN_CHATS_SETTING_SQL = `EXISTS (SELECT 1 FROM workspace_inbox_settings ocs
  WHERE ocs.account_id = app_account_id() AND ocs.agent_visibility = 'assigned')`;

/**
 * v2.4-j SQL boolean: the message row aliased `alias` is not hidden from the member of the current tenant transaction.
 * Agents and viewers never get a message hidden from the team; owners, admins and the worker (no role) do. Used only
 * while HIDE_MESSAGE_ENABLED is on (visibility-sql.ts messageNotHidden); off, hidden messages show again.
 */
export function messageNotHiddenSql(alias: string): string {
  return `(${alias}.hidden_at IS NULL OR ${SESSION_ROLE_SQL} NOT IN ('agent','viewer'))`;
}

/**
 * SQL boolean: the conversation row aliased `alias` is visible to the member
 * of the current tenant transaction, or to the member `userSql` with the role
 * `roleSql`. Pure text over fixed identifiers; every argument must be trusted
 * SQL (`alias`: letters, digits, underscore).
 */
export function conversationVisibleSql(alias: string, userSql = SESSION_USER_SQL, roleSql = SESSION_ROLE_SQL): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error('Invalid SQL alias');
  return `(${agentVisibilitySql(alias, userSql, roleSql)} AND ${memberChannelAllowsSql(alias, userSql, roleSql)})`;
}

/**
 * SQL boolean: the member of the current tenant transaction may see every chat of the workspace: an owner, admin or the worker,
 * or an agent or viewer with no limit (agent_visibility, per-channel access) whose custom role, if any, opens the chats.
 */
export const ALL_CHATS_VISIBLE_SQL = `(${SESSION_ROLE_SQL} NOT IN ('agent','viewer') OR NOT (
  EXISTS (SELECT 1 FROM workspace_inbox_settings vis WHERE vis.account_id = app_account_id() AND vis.agent_visibility <> 'all')
  OR EXISTS (SELECT 1 FROM member_channel_scopes mcs WHERE mcs.account_id = app_account_id() AND mcs.user_id = ${SESSION_USER_SQL})
  OR EXISTS (SELECT 1 FROM account_memberships acm JOIN account_roles acr ON acr.account_id = acm.account_id AND acr.id = acm.custom_role_id
    WHERE acm.account_id = app_account_id() AND acm.user_id = ${SESSION_USER_SQL} AND acr.access->>'chats' = 'none')))`;

// ---------------------------------------------------------------- per-channel team access
//
// An admin can limit an agent or viewer to some WhatsApp numbers and Instagram
// accounts (member_channel_scopes / member_channel_grants, migration
// 20261220000000_member_channel_access). A member with no scope row has every
// channel; a scope row with no grants (its channels were removed) has none.
// Owners, admins and the worker are never limited. A conversation without a
// channel id (legacy rows) is visible only to unlimited members. The same rule
// is the SQL function member_channel_allows, which the assignment trigger uses.
// Website chat (v1.2-w3): a limited member sees web chats only when their scope
// row has webchat = true (every widget together). Messenger (v2.3-f): only the chats of the
// Facebook Pages ticked for them.

const SQL_EXPR = /^[a-z_][a-z0-9_.()]*$/i;

/**
 * SQL boolean: the member `userSql` (role `roleSql`) may work on the channel of
 * the conversation row aliased `alias`. Pure text over trusted identifiers. A
 * member whose custom role has no access to chats (v3.2-a) has no channel at all.
 */
export function memberChannelAllowsSql(alias: string, userSql: string, roleSql: string): string {
  const listed = memberChannelListedSql(alias, userSql, roleSql);
  return `(NOT EXISTS (SELECT 1 FROM account_memberships mcr JOIN account_roles mcl ON mcl.account_id = mcr.account_id AND mcl.id = mcr.custom_role_id
      WHERE mcr.account_id = app_account_id() AND mcr.user_id = ${userSql} AND mcl.access->>'chats' = 'none')
    AND ${listed})`;
}

/**
 * The same without the last rule: the role and the member's own channel list only. For the filters of the reports
 * (analytics/usable-channels.ts), which hold counts and are open to a member without Chats. Never for chats.
 */
export function memberChannelListedSql(alias: string, userSql = SESSION_USER_SQL, roleSql = SESSION_ROLE_SQL): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias) || !SQL_EXPR.test(userSql)) throw new Error('Invalid SQL alias');
  return `(${roleSql} NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes mcs WHERE mcs.account_id = ${alias}.account_id AND mcs.user_id = ${userSql})
    OR CASE WHEN ${alias}.channel = 'webchat'
      THEN EXISTS (SELECT 1 FROM member_channel_scopes mcw WHERE mcw.account_id = ${alias}.account_id AND mcw.user_id = ${userSql} AND mcw.webchat)
      ELSE EXISTS (SELECT 1 FROM member_channel_grants mcg WHERE mcg.account_id = ${alias}.account_id AND mcg.user_id = ${userSql}
        AND CASE WHEN ${alias}.channel = 'instagram' THEN mcg.instagram_account_id = ${alias}.instagram_account_id
                 WHEN ${alias}.channel = 'messenger' THEN mcg.messenger_page_id = ${alias}.messenger_page_id
                 ELSE mcg.whatsapp_config_id = ${alias}.whatsapp_config_id END)
    END)`;
}

/** SQL boolean: the member of the current tenant transaction may work on the channel of row `alias`. */
export function channelAccessSql(alias: string): string {
  return memberChannelAllowsSql(alias, SESSION_USER_SQL, SESSION_ROLE_SQL);
}

/**
 * The agent_visibility rule alone (assigned, team or unassigned), for the member `userSql` with the role `roleSql`. Use
 * conversationVisibleSql, which adds the per-channel access, unless the query checks the channel itself (emit.ts).
 */
export function agentVisibilitySql(alias: string, userSql: string, roleSql: string): string {
  return `(${roleSql} NOT IN ('agent','viewer')
    OR ${alias}.assigned_agent_id IS NULL
    OR ${alias}.assigned_agent_id = ${userSql}
    OR NOT EXISTS (SELECT 1 FROM workspace_inbox_settings vis
      WHERE vis.account_id = app_account_id() AND vis.agent_visibility <> 'all')
    OR EXISTS (SELECT 1 FROM team_members mine
      JOIN team_members theirs ON theirs.account_id = mine.account_id AND theirs.team_id = mine.team_id
      WHERE mine.account_id = app_account_id() AND mine.user_id = ${userSql}
        AND theirs.user_id = ${alias}.assigned_agent_id
        AND (EXISTS (SELECT 1 FROM workspace_inbox_settings vit
            WHERE vit.account_id = app_account_id() AND vit.agent_visibility = 'assigned_or_team')
          OR (mine.is_lead AND EXISTS (SELECT 1 FROM account_memberships lead
            WHERE lead.account_id = app_account_id() AND lead.user_id = ${userSql} AND lead.role = 'agent')))))`;
}

/**
 * SQL boolean: the conversation `idSql` (an expression of its id, in the
 * current workspace) exists and is visible to the member (as conversationVisibleSql).
 */
export function conversationIdVisibleSql(idSql: string, userSql = SESSION_USER_SQL, roleSql = SESSION_ROLE_SQL): string {
  return `EXISTS (SELECT 1 FROM conversations vis_c WHERE vis_c.account_id = app_account_id() AND vis_c.id = ${idSql}
    AND ${conversationVisibleSql('vis_c', userSql, roleSql)})`;
}

/**
 * v3.2-a SQL boolean: the flow run row aliased `alias` may be read or changed by the member of the current tenant
 * transaction. A run quotes its chat, so a member with a custom role, and everyone while agents see only their own chats
 * (v3.2-b), gets only the runs of the chats they may see, as /api/crm does. Everyone else gets every run, as before.
 */
export function flowRunVisibleSql(alias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error('Invalid SQL alias');
  return `(NOT (${CUSTOM_MEMBER_SQL} OR ${OWN_CHATS_SETTING_SQL}) OR ${alias}.conversation_id IS NULL OR ${conversationIdVisibleSql(`${alias}.conversation_id`)})`;
}

/** Next's page searchParams as URLSearchParams (repeated keys kept in order). */
export function toSearchParams(params: Record<string, string | string[] | undefined>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) search.append(key, item);
    else if (value !== undefined) search.append(key, value);
  }
  return search;
}
