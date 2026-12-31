// Conversation-level inbox actions behind fixed routes: mark conversations
// read or unread, assign, resolve (v3.0-a: with its follow-ups, the handback to
// the bot and the AI summary note), archive and label them (one, or many from the bulk
// route), and export a conversation's messages as CSV. Each looks conversations
// up through the member's visibility (Stage 5), inside the caller's tenant
// transaction, so another workspace's id, or one the member cannot see, is
// not found. Nothing from a message is logged.
import { isDeletedMessage, messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { csvCell } from '@/lib/audience/csv-cell';
import { loadPhoneMask, type PhoneMaskContext } from '@/lib/inbox/masking-apply';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { handBackOnResolve } from '@/lib/inbox/automation-pause';
import { requireCloseReason } from '@/lib/inbox/close-reasons';
import { archivedSql, closeToolsEnabled, resolveHandbackEnabled, resolveSummaryEnabled } from '@/lib/inbox/resolve-flags';
import { notSpamSql } from '@/lib/inbox/spam/config';
import { queueResolveSummary } from '@/lib/inbox/resolve-summary-queue';
import { visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { clearUnreadForMe } from '@/lib/inbox/member-state';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { eligibleMembers } from '@/lib/inbox/routing';
import { toZonedIso } from '@/lib/time/workspace-time';
import { workspaceTimezone } from '@/lib/analytics/range';

export class ConversationActionError extends Error {
  constructor(readonly code: 'not_found' | 'invalid_request' | 'not_resolved' | 'spam_chat', readonly status: number) {
    super(code);
    this.name = 'ConversationActionError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Most messages one export holds (newest kept); a longer chat says so in its last row. */
export const EXPORT_MESSAGE_LIMIT = 10_000;

/**
 * Mark a visible conversation unread (at least one unread message, so it
 * shows bold with a count) or read (count 0). Returns the new count.
 */
export async function setConversationUnread(
  tx: TenantTransaction,
  accountId: string,
  conversationId: string,
  unread: boolean,
): Promise<number> {
  if (!UUID.test(conversationId)) throw new ConversationActionError('not_found', 404);
  const rows = await markConversationsUnread(tx, accountId, [conversationId], unread);
  if (!rows[0]) throw new ConversationActionError('not_found', 404);
  return rows[0].unread_count;
}

// ---------------------------------------------------------------- set-based actions
//
// The single and bulk inbox actions share these. Each changes only the
// conversations of `ids` the member may see (visibility in the WHERE, RLS for
// the workspace) and returns the ids it changed; a hidden or foreign id is
// simply not changed. The row triggers do the rest exactly as for a
// one-conversation edit: lifecycle state, who resolved it, the handling log,
// the assignee's notification and the realtime event.

/** Ids must be checked uuids before they reach SQL. */
function checkedIds(ids: readonly string[]): string[] {
  if (!ids.every((id) => UUID.test(id))) throw new ConversationActionError('invalid_request', 400);
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

/** Unread (at least one) or read (0; the member's own unread mark goes too, A01). Returns each changed conversation with its new count. */
export async function markConversationsUnread(
  tx: TenantTransaction,
  accountId: string,
  ids: readonly string[],
  unread: boolean,
): Promise<{ id: string; unread_count: number }[]> {
  const wanted = checkedIds(ids);
  if (!wanted.length) return [];
  const rows = await tx.$queryRaw<{ id: string; unread_count: number }[]>`
    UPDATE conversations SET unread_count = CASE WHEN ${unread} THEN GREATEST(unread_count, 1) ELSE 0 END,
      updated_at = NOW()
    WHERE id = ANY(${wanted}::uuid[]) AND account_id=${accountId}::uuid AND ${conversationVisible('conversations')}
    RETURNING id::text AS id, unread_count`;
  if (!unread) await clearUnreadForMe(tx, accountId, rows.map((row) => row.id));
  return rows.map((row) => ({ id: row.id, unread_count: Number(row.unread_count) }));
}

/**
 * Assign to a member of this workspace, or unassign (null). Conversations
 * already with that assignee are left alone (no repeat notification). The
 * assignee must still be able to own conversations (owner, admin or agent):
 * the rule the shared assign action applies (src/lib/actions/assign.ts
 * resolveAssignee, routing.ts eligibleMembers), so a viewer or a removed member
 * is refused. A conversation on a channel the assignee is not allowed
 * (per-channel team access, channel-access.ts) is left unchanged.
 */
export async function assignConversations(
  tx: TenantTransaction,
  accountId: string,
  ids: readonly string[],
  agentId: string | null,
): Promise<string[]> {
  const wanted = checkedIds(ids);
  if (agentId !== null) {
    if (!UUID.test(agentId)) throw new ConversationActionError('invalid_request', 400);
    if (!(await eligibleMembers(tx, accountId, [agentId])).has(agentId.toLowerCase()))
      throw new ConversationActionError('invalid_request', 400);
  }
  if (!wanted.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE conversations SET assigned_agent_id = ${agentId}::uuid
    WHERE id = ANY(${wanted}::uuid[]) AND account_id=${accountId}::uuid
      AND assigned_agent_id IS DISTINCT FROM ${agentId}::uuid AND ${conversationVisible('conversations')}
      AND (${agentId}::uuid IS NULL OR member_channel_allows(conversations.account_id, ${agentId}::uuid,
        (SELECT m.role FROM account_memberships m WHERE m.account_id=conversations.account_id AND m.user_id=${agentId}::uuid),
        conversations.channel, conversations.whatsapp_config_id, conversations.instagram_account_id, conversations.messenger_page_id))
    RETURNING id::text AS id`;
  return rows.map((row) => row.id);
}

/** Resolve (status closed), with a checked closing reason or none (A04). Already resolved conversations are left alone. */
export async function resolveConversations(
  tx: TenantTransaction,
  accountId: string,
  ids: readonly string[],
  closeReasonId: string | null = null,
): Promise<string[]> {
  const wanted = checkedIds(ids);
  if (!wanted.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE conversations SET status = 'closed', close_reason_id = ${closeReasonId}::uuid
    WHERE id = ANY(${wanted}::uuid[]) AND account_id=${accountId}::uuid AND status <> 'closed'
      AND ${conversationVisible('conversations')}
    RETURNING id::text AS id`;
  return rows.map((row) => row.id);
}

export interface ResolveOutcome {
  changed: string[];
  /** Of those, the chats given back to the bot. */
  handedBack: string[];
  summaryQueued: number;
}

/**
 * v3.0-a: a member's resolve. Closes the chats exactly as resolveConversations, then, for the ones that just closed and
 * as far as the switches and the workspace's settings allow, gives them back to the bot (handBackOnResolve) and, for a
 * single resolve only, queues the AI summary note (a bulk resolve of thousands would spend credits on each).
 * The close and the release are two statements on purpose: the handling log's trigger stores the assignee of the row that
 * closes as the person who held the chat.
 * A04: `closeReasonId` is a reason checkCloseReason returned. Without one, a compulsory reason refuses the closing here.
 */
export async function resolveWithFollowUps(
  tx: TenantTransaction,
  accountId: string,
  ids: readonly string[],
  opts: { bulk: boolean; closeReasonId?: string | null },
): Promise<ResolveOutcome> {
  const changed = await resolveConversations(tx, accountId, ids, opts.closeReasonId);
  if (closeToolsEnabled() && !opts.closeReasonId) await requireCloseReason(tx, accountId, changed);
  const handback = resolveHandbackEnabled();
  const summary = resolveSummaryEnabled() && !opts.bulk;
  if (!changed.length || (!handback && !summary)) return { changed, handedBack: [], summaryQueued: 0 };
  const [settings] = await tx.$queryRaw<{ resolve_handback_enabled: boolean; resolve_summary_enabled: boolean }[]>`
    SELECT resolve_handback_enabled, resolve_summary_enabled FROM workspace_inbox_settings WHERE account_id=${accountId}::uuid`;
  const handedBack = handback && settings?.resolve_handback_enabled !== false ? await handBackOnResolve(tx, accountId, changed) : [];
  let summaryQueued = 0;
  if (summary && settings?.resolve_summary_enabled === true)
    for (const id of changed) if (await queueResolveSummary(tx, accountId, id)) summaryQueued += 1;
  return { changed, handedBack, summaryQueued };
}

/**
 * v3.0-a: archive resolved chats (an open or a spam one is left alone; the chat also counts as read), or take them out of
 * the archive. Status, assignee and pause stay as they are. Returns the ids it changed. GREATEST: now() is when this
 * transaction began, which can be before a resolve that committed meanwhile, and archivedSql needs archived_at >= resolved_at.
 */
export async function archiveConversations(tx: TenantTransaction, accountId: string, ids: readonly string[], archived: boolean): Promise<string[]> {
  const wanted = checkedIds(ids);
  if (!wanted.length) return [];
  const rows = archived
    ? await tx.$queryRaw<{ id: string }[]>`
      UPDATE conversations SET archived_at = GREATEST(now(), resolved_at), unread_count = 0, updated_at = now()
      WHERE id = ANY(${wanted}::uuid[]) AND account_id=${accountId}::uuid AND status = 'closed'
        AND NOT ${archivedSql('conversations')} ${notSpamSql('conversations')} AND ${conversationVisible('conversations')}
      RETURNING id::text AS id`
    : await tx.$queryRaw<{ id: string }[]>`
      UPDATE conversations SET archived_at = NULL, updated_at = now()
      WHERE id = ANY(${wanted}::uuid[]) AND account_id=${accountId}::uuid AND archived_at IS NOT NULL
        AND ${conversationVisible('conversations')}
      RETURNING id::text AS id`;
  return rows.map((row) => row.id);
}

/** Apply a label of this workspace (labels.ts); an unknown label is not_found. Returns the newly labelled ids. */
export async function labelConversations(
  tx: TenantTransaction,
  accountId: string,
  ids: readonly string[],
  labelId: string,
): Promise<string[]> {
  const wanted = checkedIds(ids);
  if (!UUID.test(labelId)) throw new ConversationActionError('not_found', 404);
  const label = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM conversation_labels WHERE account_id=${accountId}::uuid AND id=${labelId}::uuid`;
  if (!label[0]) throw new ConversationActionError('not_found', 404);
  if (!wanted.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO conversation_label_links(account_id, conversation_id, label_id)
    SELECT ${accountId}::uuid, conversations.id, ${labelId}::uuid FROM conversations
    WHERE conversations.id = ANY(${wanted}::uuid[]) AND conversations.account_id=${accountId}::uuid
      AND ${conversationVisible('conversations')}
    ORDER BY conversations.id
    ON CONFLICT DO NOTHING
    RETURNING conversation_id::text AS id`;
  return rows.map((row) => row.id);
}

export interface ExportMessageRow {
  created_at: Date | string;
  sender_type: string;
  sender_name: string | null;
  content_type: string;
  content_text: string | null;
  media_url: string | null;
  status: string | null;
  deleted_by_customer_at?: Date | string | null;
  deleted_in_phone_app_at?: Date | string | null;
}

export const SENDER_LABEL: Record<string, string> = { customer: 'Customer', agent: 'Team', bot: 'Automation' };

/**
 * The CSV text for an export: a header row, then one row per message, oldest first. The last column, Deleted, is
 * there while WHATSAPP_MESSAGE_DELETE_ENABLED is on or when a message in the export is marked deleted (v1.1-r).
 */
export function conversationCsv(rows: readonly ExportMessageRow[], options: { mask: boolean; truncated: boolean; timeZone: string }): string {
  const text = (value: string | null) => (options.mask ? maskPhonesInText(value) : value);
  const showDeleted = messageDeleteEnabled() || rows.some(isDeletedMessage);
  const lines = [['Time', 'From', 'Sender', 'Type', 'Text', 'Attachment', 'Status', ...(showDeleted ? ['Deleted'] : [])].map(csvCell).join(',')];
  for (const row of rows) {
    lines.push([
      toZonedIso(row.created_at, options.timeZone),
      SENDER_LABEL[row.sender_type] ?? row.sender_type,
      row.sender_type === 'customer' ? '' : (row.sender_name ?? ''),
      row.content_type,
      text(row.content_text) ?? '',
      row.media_url ? 'yes' : '',
      row.status ?? '',
      ...(showDeleted ? [row.deleted_by_customer_at ? 'by customer' : row.deleted_in_phone_app_at ? 'in WhatsApp Business app' : ''] : []),
    ].map(csvCell).join(','));
  }
  if (options.truncated) lines.push(csvCell(`Only the latest ${EXPORT_MESSAGE_LIMIT} messages are included`));
  return `${lines.join('\r\n')}\r\n`;
}

/** A safe download name: the contact's name (letters, digits, dashes) or "chat". */
export function exportFileName(contactName: string | null | undefined): string {
  const slug = (contactName ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || 'chat'}.csv`;
}

/** The visible conversation's messages as CSV, phone numbers masked for a masked member. */
export async function exportConversation(
  tx: TenantTransaction,
  context: PhoneMaskContext,
  conversationId: string,
): Promise<{ csv: string; fileName: string }> {
  if (!UUID.test(conversationId)) throw new ConversationActionError('not_found', 404);
  const accountId = context.accountId;
  const found = await tx.$queryRaw<{ name: string | null }[]>`
    SELECT ct.name FROM conversations
    LEFT JOIN contacts ct ON ct.account_id=conversations.account_id AND ct.id=conversations.contact_id
    WHERE conversations.id=${conversationId}::uuid AND conversations.account_id=${accountId}::uuid
      AND ${conversationVisible('conversations')}`;
  if (!found[0]) throw new ConversationActionError('not_found', 404);
  const mask = await loadPhoneMask(tx, context);
  // v2.4-j: while HIDE_MESSAGE_ENABLED is on, agents and viewers do not get messages hidden from the team; owners and
  // admins do. Off: exactly the query main ran.
  const notHidden = hideMessagesEnabled() && visibilityRestricted(context.role) ? Prisma.sql` AND m.hidden_at IS NULL` : Prisma.empty;
  const rows = await tx.$queryRaw<ExportMessageRow[]>`
    SELECT * FROM (
      SELECT m.created_at, m.sender_type, p.full_name AS sender_name, m.content_type, m.content_text, m.media_url, m.status,
        m.deleted_by_customer_at, m.deleted_in_phone_app_at
      FROM messages m
      LEFT JOIN profiles p ON p.user_id=m.sender_id AND p.account_id=m.account_id
      WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid${notHidden}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ${EXPORT_MESSAGE_LIMIT + 1}
    ) recent ORDER BY created_at, sender_type`;
  const truncated = rows.length > EXPORT_MESSAGE_LIMIT;
  const kept = truncated ? rows.slice(1) : rows;
  const name = mask ? maskPhonesInText(found[0].name) : found[0].name;
  const timeZone = await workspaceTimezone(tx, accountId);
  return { csv: conversationCsv(kept, { mask, truncated, timeZone }), fileName: exportFileName(name) };
}
