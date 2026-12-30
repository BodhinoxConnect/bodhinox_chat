// A01 225: a chat being cleared or deleted and a contact merge never overlap. The job removes messages by their arrival
// number, so messages a merge moves into the chat (or out of it) would be lost or survive. A merge holds a lock per chat
// it may move and refuses while a job names one of them; a request for such a chat is refused while the merge runs.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';

export const CHAT_DELETE_JOB = 'inbox.chat_delete';

/** A contact merge is moving this chat's messages right now: ask again in a moment. */
export class ChatBusyError extends Error {
  readonly code = 'chat_busy';
  readonly status = 409;
  constructor() { super('This chat is being merged. Try again in a moment.'); this.name = 'ChatBusyError'; }
}

const lockKey = (conversationId: string) => `chat-move:${conversationId.toLowerCase()}`;

/** For a merge, before it takes any other lock. Held until its transaction ends; in one order, so two merges cannot block each other. */
export async function lockChatsForMove(tx: TenantTransaction, conversationIds: string[]): Promise<void> {
  for (const id of [...conversationIds].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(id)},0))`;
}

/** For a clear or delete request, before it waits for the conversation's row. */
export async function assertChatNotMoving(tx: TenantTransaction, conversationId: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ free: boolean }[]>`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${lockKey(conversationId)},0)) AS free`;
  if (!row?.free) throw new ChatBusyError();
}

/** True while a clear or delete (with `action`, only that one) of one of these chats is waiting or running. */
export async function chatDeletePending(tx: TenantTransaction, accountId: string, conversationIds: string[], action: string | null = null): Promise<boolean> {
  if (!conversationIds.length) return false;
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND type=${CHAT_DELETE_JOB}
    AND status IN ('pending','running') AND payload->>'conversationId'=ANY(${conversationIds}::text[])
    AND (${action}::text IS NULL OR payload->>'action'=${action})) AS found`;
  return row?.found === true;
}

/**
 * True while this chat waits to be deleted and holds nothing newer than the request. An automated message written now would
 * keep it alive as a new chat (B01: payment reminders, order and payment flows). Asked before such a send or start.
 */
export async function chatBeingDeleted(tx: TenantTransaction, accountId: string, conversationId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM jobs j WHERE j.tenant_id=${accountId}::uuid AND j.type=${CHAT_DELETE_JOB}
    AND j.status IN ('pending','running') AND j.payload->>'conversationId'=${conversationId} AND j.payload->>'action'='delete'
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid
      AND m.arrival_sequence > CASE WHEN j.type=${CHAT_DELETE_JOB} THEN (j.payload->>'cutoff')::bigint END)) AS found`;
  return row?.found === true;
}

/** SQL: message `m` is one a waiting or running clear or delete of its chat removes. CASE: only this job's payload is read as a number. */
export const messageBeingRemoved = () => Prisma.sql`EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=m.account_id AND j.type=${CHAT_DELETE_JOB}
  AND j.status IN ('pending','running') AND j.payload->>'conversationId'=m.conversation_id::text
  AND m.arrival_sequence <= CASE WHEN j.type=${CHAT_DELETE_JOB} THEN (j.payload->>'cutoff')::bigint END)`;
