// v3.0-a: the switches of the resolve and archive batch, and (A04) of the closing tools, the inbox rules, the holding reply and the schedule tools. Each is off unless exactly 'true', is read at run time,
// and is independent of the others.
//   RESOLVE_HANDBACK_ENABLED (web): a member's resolve gives the chat back to the bot. Off: a resolve only closes it.
//   RESOLVE_SUMMARY_ENABLED (web queues, worker runs): an AI summary note after a member resolves one chat. Off: nothing
//     is queued, and a queued job ends without calling the AI.
//   INBOX_ARCHIVE_ENABLED (web): archive resolved chats, and the Archived view. Off: nothing reads archived_at, so a chat
//     archived earlier is back in the normal views, and the archive actions are refused.
//   INBOX_CLOSE_TOOLS_ENABLED (A04 203, 229; worker first, then web): closing quiet chats after minutes and not while a
//     scheduled reply waits, and closing reasons. Off: the hours count, no reason is asked for, stored or shown, the routes
//     answer 404. What was stored stays.
//   INBOX_RULES_ENABLED (A04 198, 206, 224, 238; worker first, then web): topic labels, inbox rules and quiet Instagram
//     messages. Off: labels are read and written as before, rules do nothing, every message opens its chat, the routes
//     answer 404. A chat still keeps at most one topic (a database trigger), and what was stored stays.
//   INBOX_WAIT_REPLY_ENABLED (A04 237; worker first, then web): the holding reply to a customer who waits. Off: no settings
//     are shown or taken, nothing is queued, and a waiting inbox.wait_reply job ends without sending. What was stored stays.
//   INBOX_SCHEDULE_TOOLS_ENABLED (A04 197, 218; worker first, then web): pausing and repeating scheduled replies, a reminder about one
//     message and by email. Off: the routes take and answer what they did before, a repeat that waits is not sent, and not later
//     either; a paused message stays paused and is not listed. What was stored stays.
import { Prisma } from '@prisma/client';

type Env = Record<string, string | undefined>;

export function resolveHandbackEnabled(env: Env = process.env): boolean {
  return env.RESOLVE_HANDBACK_ENABLED === 'true';
}

export function resolveSummaryEnabled(env: Env = process.env): boolean {
  return env.RESOLVE_SUMMARY_ENABLED === 'true';
}

export function inboxArchiveEnabled(env: Env = process.env): boolean {
  return env.INBOX_ARCHIVE_ENABLED === 'true';
}

export function closeToolsEnabled(env: Env = process.env): boolean {
  return env.INBOX_CLOSE_TOOLS_ENABLED === 'true';
}

export function inboxRulesEnabled(env: Env = process.env): boolean {
  return env.INBOX_RULES_ENABLED === 'true';
}

export function waitReplyEnabled(env: Env = process.env): boolean {
  return env.INBOX_WAIT_REPLY_ENABLED === 'true';
}

export function scheduleToolsEnabled(env: Env = process.env): boolean {
  return env.INBOX_SCHEDULE_TOOLS_ENABLED === 'true';
}

/**
 * SQL boolean: the conversation row aliased `alias` is archived. Only a resolved chat can be, and only until it is
 * reopened: a later resolve has a newer resolved_at, so an old archived_at never hides the chat again. The browser's twin
 * is isArchived (inbox-filters.ts).
 */
export function archivedSql(alias: string): Prisma.Sql {
  if (!/^[a-z_]+$/.test(alias)) throw new Error('Invalid SQL alias');
  return Prisma.raw(`(${alias}.archived_at IS NOT NULL AND ${alias}.status = 'closed'
    AND ${alias}.archived_at >= COALESCE(${alias}.resolved_at, '-infinity'::timestamptz))`);
}
