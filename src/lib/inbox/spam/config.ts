// spam-a: the two switches and the fixed names. Both are off unless exactly 'true', on web and worker alike, and they
// are independent of each other.
// Spam off: nothing reads or writes spam_at, no rule runs, the routes answer 404 and a chat marked earlier is back in
// the normal views. Block off: no request is taken and a queued one ends without calling Meta.
import { Prisma } from '@prisma/client';

type Env = Record<string, string | undefined>;

export function spamProtectionEnabled(env: Env = process.env): boolean {
  return env.WHATSAPP_SPAM_PROTECTION_ENABLED === 'true';
}

export function whatsappBlockEnabled(env: Env = process.env): boolean {
  return env.WHATSAPP_BLOCK_USERS_ENABLED === 'true';
}

/** The rules' reasons. A person's mark is 'manual'; 'ai' is reserved in the database for a later check. */
export type SpamRule = 'link' | 'blocked_word' | 'repeated';

/** `AND` the conversation row aliased `alias` is not in Spam; nothing at all while the switch is off. */
export function notSpamSql(alias: string): Prisma.Sql {
  return spamProtectionEnabled() ? Prisma.raw(`AND ${alias}.spam_at IS NULL`) : Prisma.empty;
}

/**
 * The `bot_paused` column of the conversation row aliased `alias`, for a sender that decides on it directly: a chat in
 * Spam counts as paused, so no marketing is written to it. The plain column while the switch is off.
 */
export function botPausedSql(alias: string): Prisma.Sql {
  return Prisma.raw(spamProtectionEnabled() ? `(${alias}.bot_paused OR ${alias}.spam_at IS NOT NULL) AS bot_paused` : `${alias}.bot_paused`);
}
