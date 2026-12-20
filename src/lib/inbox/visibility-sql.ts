// Stage 5 (5E): the agent-visibility predicate (inbox-scope.ts) as a Prisma
// fragment for the server paths that look a conversation up by id before
// acting on it (send a form, product or payment link, schedule a reply, notes,
// reminders, AI context). Server only: inbox-scope.ts stays free of
// @prisma/client because client components import it.
//
// The predicate reads the role from the tenant transaction (app.account_role),
// so it is true for owners, admins, the worker (no role) and every workspace on
// the default visibility 'all': those queries behave exactly as before.
import { Prisma } from '@prisma/client';
import { conversationVisibleSql, messageNotHiddenSql } from './inbox-scope';
import { hideMessagesEnabled } from './hidden-message';

/** `AND`-able SQL: the conversation row aliased `alias` is visible to the member of this transaction. */
export function conversationVisible(alias: string): Prisma.Sql {
  return Prisma.raw(conversationVisibleSql(alias));
}

/**
 * v2.4-j: ` AND <the message row aliased alias is not hidden from the member of this transaction>` while
 * HIDE_MESSAGE_ENABLED is on; empty while it is off, so the query is exactly the one main ran. Append it directly
 * after a condition (no `AND` before it).
 */
export function messageNotHidden(alias: string): Prisma.Sql {
  return hideMessagesEnabled() ? Prisma.raw(` AND ${messageNotHiddenSql(alias)}`) : Prisma.empty;
}
