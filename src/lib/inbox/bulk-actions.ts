// Bulk inbox actions (batch 7): assign, resolve, label, mark read, mark
// unread, mute or unmute for the member alone (A01, while INBOX_CHAT_TOOLS_ENABLED is on), archive or unarchive (v3.0-a, while INBOX_ARCHIVE_ENABLED is on) the conversations ticked in the list, or every conversation matching the list's
// filter (at most MAX_BULK_CONVERSATIONS). The targets are worked out once,
// through the member's visibility, then changed in chunks of BULK_CHUNK, each
// in its own tenant transaction with its own audit row, so one request never
// holds thousands of row locks. Each chunk runs the same set-based action the
// single-conversation routes use (conversation-actions.ts), which re-checks
// visibility and lets the row triggers send the realtime events.
// Marking as read also queues WhatsApp read receipts when the workspace sends them (v1.3-q, read-receipts.ts).
// Ids only reach the audit log; no customer content is logged.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import {
  archiveConversations,
  assignConversations,
  labelConversations,
  markConversationsUnread,
  resolveWithFollowUps,
} from './conversation-actions';
import { checkCloseReason, requireCloseReason } from './close-reasons';
import { matchingConversationIds } from './conversation-list';
import { chatToolsEnabled } from './chat-tools-flag';
import { changeMemberState } from './member-state';
import { closeToolsEnabled, inboxArchiveEnabled } from './resolve-flags';
import { messengerEnabled } from '@/lib/messenger/config';
import { webchatEnabled } from '@/lib/webchat/config';
import { inboxFiltersV2Enabled } from './filters-v2-flag';
import { hasV2ListParams, parseListQuery } from './inbox-filters';
import { conversationVisible } from './visibility-sql';
import { ownerFromAssignment } from '@/lib/contacts/owner-auto';
import { queueBulkAssignmentAlert } from '@/lib/notifications/assignment-alert';
import { queueReadReceipts } from '@/lib/whatsapp/read-receipts';

/** The most conversations one "every conversation matching" action reaches. */
export const MAX_BULK_CONVERSATIONS = 5000;
/** Conversations changed per transaction. */
export const BULK_CHUNK = 500;
/** The most ticked ids one request names (ten pages of the list). */
export const MAX_BULK_IDS = 500;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).transform((id) => id.toLowerCase());

const bulkSchema = z.object({
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('assign'), agentId: uuid.nullable() }).strict(),
    // A04: one closing reason for all the chats (while INBOX_CLOSE_TOOLS_ENABLED is on).
    z.object({ type: z.literal('resolve'), close_reason_id: uuid.nullable().optional() }).strict(),
    z.object({ type: z.literal('label'), labelId: uuid }).strict(),
    z.object({ type: z.literal('read') }).strict(),
    z.object({ type: z.literal('unread') }).strict(),
    z.object({ type: z.literal('archive') }).strict(),
    z.object({ type: z.literal('unarchive') }).strict(),
    z.object({ type: z.literal('mute') }).strict(),
    z.object({ type: z.literal('unmute') }).strict(),
  ]),
  target: z.union([
    z.object({ ids: z.array(uuid).min(1).max(MAX_BULK_IDS) }).strict(),
    /** The list's query parameters (inbox-filters.ts listQueryParams). */
    z.object({ query: z.string().max(4000) }).strict(),
  ]),
}).strict();

export class BulkConversationError extends Error {
  constructor(readonly code: 'invalid_request' | 'too_many', readonly status = 400, readonly matched?: number) {
    super(code);
    this.name = 'BulkConversationError';
  }
}

export interface BulkConversationResult {
  /** Conversations the action was applied to (visible and in the workspace). */
  matched: number;
  /** Of those, how many changed (already resolved, assigned or labelled ones do not). */
  changed: number;
  /** Ticked ids the member may not act on (another workspace, hidden, or gone). */
  refusedIds: string[];
}

type Actor = TenantContext & { userId: string };

export async function bulkConversationAction(ctx: Actor, input: unknown): Promise<BulkConversationResult> {
  const parsed = bulkSchema.safeParse(input);
  if (!parsed.success) throw new BulkConversationError('invalid_request');
  const { action, target } = parsed.data;
  if ((action.type === 'archive' || action.type === 'unarchive') && !inboxArchiveEnabled()) throw new BulkConversationError('invalid_request');
  if ((action.type === 'mute' || action.type === 'unmute') && !chatToolsEnabled()) throw new BulkConversationError('invalid_request');
  if (action.type === 'resolve' && action.close_reason_id !== undefined && !closeToolsEnabled()) throw new BulkConversationError('invalid_request');

  let closeReasonId: string | null = null;
  const { ids, refusedIds } = await withTenant(ctx, async (tx) => {
    if (action.type === 'resolve') closeReasonId = await checkCloseReason(tx, ctx.accountId, action.close_reason_id);
    if ('ids' in target) {
      const wanted = [...new Set(target.ids)];
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT conversations.id::text AS id FROM conversations
        WHERE conversations.account_id=${ctx.accountId}::uuid AND conversations.id = ANY(${wanted}::uuid[])
          AND ${conversationVisible('conversations')}`;
      const allowed = new Set(rows.map((row) => row.id));
      return { ids: wanted.filter((id) => allowed.has(id)), refusedIds: wanted.filter((id) => !allowed.has(id)) };
    }
    const params = new URLSearchParams(target.query);
    // v3.0-b: a filter this server would ignore must never widen a bulk action (a tab left open while the switch went off).
    if (!inboxFiltersV2Enabled() && hasV2ListParams(params)) throw new BulkConversationError('invalid_request');
    const query = parseListQuery(params, { webchat: webchatEnabled(), messenger: messengerEnabled(), filtersV2: inboxFiltersV2Enabled() });
    // The same for a channel that is switched off (website chat, Messenger): it must never become every channel.
    if (params.get('channel') && !query.channel) throw new BulkConversationError('invalid_request');
    const matching = await matchingConversationIds(tx, ctx, query, MAX_BULK_CONVERSATIONS);
    if (matching.length > MAX_BULK_CONVERSATIONS) throw new BulkConversationError('too_many', 400, matching.length);
    return { ids: matching, refusedIds: [] as string[] };
  });
  // Before the first chunk, so a missing compulsory reason closes nothing; each chunk checks again.
  if (action.type === 'resolve' && !closeReasonId && closeToolsEnabled()) await withTenant(ctx, (tx) => requireCloseReason(tx, ctx.accountId, ids));

  let changed = 0;
  const bulkId = randomUUID();
  for (let start = 0; start < ids.length; start += BULK_CHUNK) {
    const chunk = ids.slice(start, start + BULK_CHUNK);
    changed += await withTenant(ctx, async (tx) => {
      let changedIds: string[];
      switch (action.type) {
        case 'assign':
          // P3 row 10a: a bulk assignment of several chats starts no conversation_assigned flow (the
          // conversations trigger skips while app.bulk_action is on for this transaction).
          if (ids.length > 1) await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
          changedIds = await assignConversations(tx, ctx.accountId, chunk, action.agentId);
          if (action.agentId) await ownerFromAssignment(tx, ctx, changedIds, action.agentId);
          // A03 (236): one email and push for all of them; for a single chat the trigger queues it.
          if (action.agentId && ids.length > 1)
            await queueBulkAssignmentAlert(tx, { accountId: ctx.accountId, actorUserId: ctx.userId, agentId: action.agentId,
              conversationIds: changedIds, bulkId, part: start / BULK_CHUNK, parts: Math.ceil(ids.length / BULK_CHUNK) });
          break;
        case 'resolve':
          // v1.2-c: closing several chats at once sends no conversation.closed webhooks.
          if (ids.length > 1) await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
          // v3.0-a: also hands the chats back to the bot (when on); it never queues AI summaries, even for one chat.
          changedIds = (await resolveWithFollowUps(tx, ctx.accountId, chunk, { bulk: true, closeReasonId })).changed;
          break;
        case 'label':
          changedIds = await labelConversations(tx, ctx.accountId, chunk, action.labelId);
          break;
        case 'read':
        case 'unread':
          if (action.type === 'read') await queueReadReceipts(tx, ctx, chunk);
          changedIds = (await markConversationsUnread(tx, ctx.accountId, chunk, action.type === 'unread')).map((row) => row.id);
          break;
        case 'archive':
        case 'unarchive':
          changedIds = await archiveConversations(tx, ctx.accountId, chunk, action.type === 'archive');
          break;
        case 'mute':
        case 'unmute':
          changedIds = await changeMemberState(tx, ctx, chunk, 'muted_at', action.type === 'mute');
          break;
      }
      // A01: a mute is the member's own setting, like the single mute, a star or a pin: no audit row, which admins would read.
      if (action.type === 'mute' || action.type === 'unmute') return changedIds.length;
      const detail = {
        scope: 'ids' in target ? 'selected' : 'matching',
        requested: chunk.length,
        changed: changedIds.length,
        conversation_ids: changedIds,
        ...(action.type === 'assign' ? { agent_id: action.agentId } : {}),
        ...(action.type === 'label' ? { label_id: action.labelId } : {}),
        ...(closeReasonId ? { close_reason_id: closeReasonId } : {}),
      };
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${`inbox.bulk_${action.type}`}, NULL, ${JSON.stringify(detail)}::jsonb)`;
      return changedIds.length;
    });
  }
  return { matched: ids.length, changed, refusedIds };
}
