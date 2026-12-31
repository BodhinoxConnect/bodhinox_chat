// Who handled a conversation (team management, group 1): its assignments,
// resolves and reopens from conversation_handling_events (written only by the
// database trigger in 20261119000000), with each member's display name.
//
// Read inside the member's tenant transaction, so RLS keeps it to the
// workspace, and through the agent-visibility predicate, so an agent limited
// to their own chats cannot read another agent's history either. A member who
// has left the workspace keeps their id in the log; their name is null and the
// UI calls them a former member.
import { Prisma } from '@prisma/client';

import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { closeToolsEnabled } from './resolve-flags';
import { conversationVisible } from './visibility-sql';

export type HandlingKind = 'assigned' | 'unassigned' | 'resolved' | 'reopened';

export interface HandlingPerson {
  id: string;
  /** Null when the member has left the workspace. */
  name: string | null;
}

export interface HandlingEvent {
  id: string;
  kind: HandlingKind;
  from: HandlingPerson | null;
  to: HandlingPerson | null;
  /** Null: done automatically (routing, the worker, a customer message reopening it). */
  actor: HandlingPerson | null;
  at: string;
  /** A04: why it was closed, on 'resolved' events with a reason while INBOX_CLOSE_TOOLS_ENABLED is on; absent otherwise. */
  close_reason?: { id: string; name: string };
}

export class ConversationNotFoundError extends Error {
  constructor() {
    super('Conversation not found');
    this.name = 'ConversationNotFoundError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Newest events first; a long-lived chat's history is capped at this many rows. */
export const HANDLING_HISTORY_LIMIT = 200;

interface Row {
  id: string;
  kind: HandlingKind;
  from_user_id: string | null;
  to_user_id: string | null;
  actor_user_id: string | null;
  created_at: Date;
  from_name: string | null;
  to_name: string | null;
  actor_name: string | null;
  from_member: boolean;
  to_member: boolean;
  actor_member: boolean;
  reason_id?: string | null;
  reason_name?: string | null;
}

const person = (id: string | null, name: string | null, member: boolean): HandlingPerson | null =>
  id ? { id, name: member ? (name?.trim() || null) : null } : null;

export async function conversationHandlingHistory(ctx: TenantContext, conversationId: string): Promise<HandlingEvent[]> {
  if (!UUID.test(conversationId)) throw new ConversationNotFoundError();
  return withTenant(ctx, async (tx) => {
    const [visible] = await tx.$queryRaw<{ ok: boolean }[]>(Prisma.sql`
      SELECT true AS ok FROM conversations c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${conversationId}::uuid AND ${conversationVisible('c')}`);
    if (!visible) throw new ConversationNotFoundError();
    const reasons = closeToolsEnabled();
    // A name is shown only while the person is still a member of this workspace.
    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT e.id::text, e.kind, e.from_user_id::text, e.to_user_id::text, e.actor_user_id::text, e.created_at,
        pf.full_name AS from_name, pt.full_name AS to_name, pa.full_name AS actor_name,
        (mf.user_id IS NOT NULL) AS from_member, (mt.user_id IS NOT NULL) AS to_member, (ma.user_id IS NOT NULL) AS actor_member
        ${reasons ? Prisma.sql`, cr.id::text AS reason_id, cr.name AS reason_name` : Prisma.empty}
      FROM conversation_handling_events e
      ${reasons ? Prisma.sql`LEFT JOIN conversation_close_reasons cr ON cr.account_id = e.account_id AND cr.id = e.close_reason_id` : Prisma.empty}
      LEFT JOIN account_memberships mf ON mf.account_id = e.account_id AND mf.user_id = e.from_user_id
      LEFT JOIN account_memberships mt ON mt.account_id = e.account_id AND mt.user_id = e.to_user_id
      LEFT JOIN account_memberships ma ON ma.account_id = e.account_id AND ma.user_id = e.actor_user_id
      LEFT JOIN profiles pf ON pf.user_id = mf.user_id
      LEFT JOIN profiles pt ON pt.user_id = mt.user_id
      LEFT JOIN profiles pa ON pa.user_id = ma.user_id
      WHERE e.account_id = ${ctx.accountId}::uuid AND e.conversation_id = ${conversationId}::uuid
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${HANDLING_HISTORY_LIMIT}`);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      from: person(r.from_user_id, r.from_name, r.from_member),
      to: person(r.to_user_id, r.to_name, r.to_member),
      actor: person(r.actor_user_id, r.actor_name, r.actor_member),
      at: new Date(r.created_at).toISOString(),
      ...(r.reason_id ? { close_reason: { id: r.reason_id, name: r.reason_name ?? '' } } : {}),
    }));
  });
}

/**
 * SQL boolean over the conversations row aliased `c`: `memberId` (a checked
 * uuid) handled it. Shared with the inbox list's "Handled by" filter.
 */
export function handledBySql(memberId: string): Prisma.Sql {
  return Prisma.sql`(c.assigned_agent_id = ${memberId}::uuid OR c.resolved_by = ${memberId}::uuid
    OR EXISTS (SELECT 1 FROM conversation_handling_events e
      WHERE e.account_id = c.account_id AND e.conversation_id = c.id
        AND (e.to_user_id = ${memberId}::uuid OR e.actor_user_id = ${memberId}::uuid))
    OR EXISTS (SELECT 1 FROM messages m
      WHERE m.account_id = c.account_id AND m.sender_id = ${memberId}::uuid AND m.conversation_id = c.id))`;
}

/** Conversations of one customer that lastHandlersTx looks at, newest first. */
const LAST_HANDLER_CONVERSATIONS = 20;

/**
 * Who handled this customer, newest first: they replied, were given the chat or had it when it was resolved, in any of
 * the customer's recent conversations. The caller checks who may still take a chat (people may have left). Not the
 * person who made an assignment: the worker writes as the AI's configured owner.
 */
export async function lastHandlersTx(tx: TenantTransaction, accountId: string, contactId: string, limit = 5): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>(Prisma.sql`
    WITH recent AS (
      SELECT c.id FROM conversations c WHERE c.account_id = ${accountId}::uuid AND c.contact_id = ${contactId}::uuid
      ORDER BY c.last_message_at DESC NULLS LAST, c.id LIMIT ${LAST_HANDLER_CONVERSATIONS}
    ), handled AS (
      SELECT e.to_user_id AS user_id, e.created_at FROM conversation_handling_events e
      WHERE e.account_id = ${accountId}::uuid AND e.conversation_id IN (SELECT id FROM recent)
        AND e.kind IN ('assigned', 'resolved') AND e.to_user_id IS NOT NULL
      UNION ALL
      SELECT m.sender_id, m.created_at FROM messages m
      WHERE m.account_id = ${accountId}::uuid AND m.conversation_id IN (SELECT id FROM recent)
        AND m.sender_type = 'agent' AND m.sender_id IS NOT NULL
    )
    SELECT user_id::text AS user_id FROM handled GROUP BY user_id ORDER BY max(created_at) DESC, user_id LIMIT ${limit}`);
  return rows.map((r) => r.user_id.toLowerCase());
}

/** The most conversation ids one "Handled by" lookup returns. */
export const HANDLED_BY_LIMIT = 5000;

/**
 * Ids of the conversations, visible to the caller, that `memberId` handled:
 * assigned to them now or at any time, resolved by them, an assignment they
 * made, or a message they sent. Empty for a malformed id or someone outside
 * the workspace (their rows are not in it).
 */
export async function conversationsHandledBy(ctx: TenantContext, memberId: string): Promise<string[]> {
  if (!UUID.test(memberId)) return [];
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c.id::text FROM conversations c
      WHERE c.account_id = ${ctx.accountId}::uuid AND ${conversationVisible('c')}
        AND ${handledBySql(memberId)}
      ORDER BY c.last_message_at DESC NULLS LAST, c.id
      LIMIT ${HANDLED_BY_LIMIT}`);
    return rows.map((r) => r.id);
  });
}
