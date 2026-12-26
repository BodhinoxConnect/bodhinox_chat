/**
 * Hide a message from the team ("delete for me", v2.4-j). The route checks HIDE_MESSAGE_ENABLED and the caller's role.
 *
 * Hiding sets hidden_at and hidden_by; from then on agents and viewers never read the row (query.ts scope, search,
 * the chat export and the message log), while owners, admins, compliance exports, the v1 API and the worker still do.
 * The customer keeps the message: nothing here calls Meta. Both actions are audited with the conversation id only;
 * nothing from the message is logged or stored in the audit entry. Fully synchronous: no job, no external call.
 * Server only.
 */
import { Prisma } from '@prisma/client';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, isAccountRole } from '@/lib/auth/roles';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { FIRST_MESSAGE_CHARS } from '@/lib/contacts/first-message';
import { visibilityRestricted } from './inbox-scope';
import { conversationVisible } from './visibility-sql';
import { HIDDEN_PREVIEW } from './hidden-message';

export type HideOutcome = 'hidden' | 'already' | 'not_found' | 'deleted';
export type UnhideOutcome = 'shown' | 'already' | 'not_found';

interface Target {
  id: string;
  conversation_id: string;
  hidden: boolean;
  deleted: boolean;
}

/** The message, locked with its conversation, when it is in a chat the caller can see (agents: and not hidden). */
async function lockTarget(tx: TenantTransaction, ctx: TenantContext, messageId: string): Promise<Target | null> {
  const notHidden = visibilityRestricted(ctx.role) ? Prisma.sql`AND m.hidden_at IS NULL` : Prisma.empty;
  const rows = await tx.$queryRaw<Target[]>`
    SELECT m.id::text AS id, m.conversation_id::text AS conversation_id, m.hidden_at IS NOT NULL AS hidden,
      (m.deleted_by_customer_at IS NOT NULL OR m.deleted_in_phone_app_at IS NOT NULL) AS deleted
    FROM messages m
    JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
    WHERE m.account_id=${ctx.accountId}::uuid AND m.id=${messageId}::uuid ${notHidden}
      AND ${conversationVisible('c')}
    FOR NO KEY UPDATE OF m, c`;
  return rows[0] ?? null;
}

async function audit(tx: TenantTransaction, ctx: TenantContext, action: string, target: Target): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,${action},${target.id},
      ${JSON.stringify({ conversation_id: target.conversation_id })}::jsonb)`;
}

/** Agents and above. A message the customer or the phone app already deleted is refused ('deleted'). */
export async function hideMessage(tx: TenantTransaction, ctx: TenantContext, messageId: string): Promise<HideOutcome> {
  // The route checks the role too; a viewer (or a context without a member) never hides.
  if (!ctx.userId || !isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'agent')) throw new ForbiddenError('Insufficient workspace role');
  const target = await lockTarget(tx, ctx, messageId);
  if (!target) return 'not_found';
  if (target.deleted) return 'deleted';
  if (target.hidden) return 'already';
  await tx.$executeRaw`UPDATE messages SET hidden_at=now(), hidden_by=${ctx.userId}::uuid
    WHERE account_id=${ctx.accountId}::uuid AND id=${target.id}::uuid AND hidden_at IS NULL`;
  // The list preview no longer quotes it when it is the newest message (the same guard as message-revoke.ts).
  await tx.$executeRaw`UPDATE conversations SET last_message_text=${HIDDEN_PREVIEW}, updated_at=now()
    WHERE account_id=${ctx.accountId}::uuid AND id=${target.conversation_id}::uuid AND NOT EXISTS (
      SELECT 1 FROM messages d JOIN messages n ON n.account_id=d.account_id AND n.conversation_id=d.conversation_id
        AND (n.created_at, n.arrival_sequence) > (d.created_at, d.arrival_sequence)
      WHERE d.account_id=${ctx.accountId}::uuid AND d.id=${target.id}::uuid)`;
  // The copy kept for the segment rule "first message contains" (S7c) goes too, or its words could still be tested. Not restored either.
  await tx.$executeRaw`UPDATE contacts c SET first_message_text=NULL
    FROM messages m JOIN conversations v ON v.account_id=m.account_id AND v.id=m.conversation_id
    WHERE m.account_id=${ctx.accountId}::uuid AND m.id=${target.id}::uuid AND m.sender_type='customer'
      AND c.account_id=m.account_id AND c.id=v.contact_id AND c.first_message_text=left(m.content_text, ${FIRST_MESSAGE_CHARS}::int)`;
  await audit(tx, ctx, 'inbox.message_hidden', target);
  return 'hidden';
}

/** Admins and owners only (the route checks too). The list preview is not restored; the next message replaces it. */
export async function unhideMessage(tx: TenantTransaction, ctx: TenantContext, messageId: string): Promise<UnhideOutcome> {
  if (!ctx.userId || !isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  const target = await lockTarget(tx, ctx, messageId);
  if (!target) return 'not_found';
  if (!target.hidden) return 'already';
  await tx.$executeRaw`UPDATE messages SET hidden_at=NULL, hidden_by=NULL
    WHERE account_id=${ctx.accountId}::uuid AND id=${target.id}::uuid`;
  await audit(tx, ctx, 'inbox.message_unhidden', target);
  return 'shown';
}
