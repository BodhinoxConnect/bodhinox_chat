// Stage 5 (5D): timed pause of automated replies.
//
//   conversations.bot_paused        automated replies are paused
//   conversations.bot_paused_until  NULL: until someone resumes them (the
//                                   behaviour before Stage 5); a time: the
//                                   pause ends then, and an expired pause
//                                   reads as not paused (pauseActive) and is
//                                   cleared on the next write (clearExpiredPause),
//                                   which also hands an assigned chat back to the
//                                   AI when the member who paused still holds it
//                                   and no teammate has written since
//   conversations.bot_paused_by     the member who paused (null: a flow, an
//                                   automation, or a path that predates Stage 5)
//
// The trigger conversations_pause_reset (20261118300000) turns any write of
// bot_paused=true that does not come from this module into "until resumed",
// and clears the time and author on resume. The writers here mark their
// transaction with app.pause_explicit so the trigger keeps what they set.
//
// v3.0-a: handBackOnResolve does the inbox Resume for chats a member just resolved.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types';
import { messengerAutomationEnabled } from '@/lib/messenger/config';
import { pauseEndsAt } from './pause-state';

/** Which conversations a pause covers: one conversation, or every conversation of a contact. */
export type PauseTarget = { conversationId: string; contactId?: never } | { contactId: string; conversationId?: never };

export type PauseInput = PauseTarget & {
  /** One of PAUSE_MINUTES_CHOICES (src/lib/flows/types.ts); null pauses until resumed. */
  minutes: number | null;
  /** The member who paused (null for a flow or automation). */
  byUserId: string | null;
};

export type ResumeInput = PauseTarget & { byUserId: string | null };

export class AutomationPauseError extends Error {
  constructor(readonly code: 'invalid_pause') {
    super(code);
    this.name = 'AutomationPauseError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A pause length the pause control and the Actions step offer (30 minutes to 1 day, or until resumed). */
export function isPauseChoice(minutes: unknown): minutes is number | null {
  return (PAUSE_MINUTES_CHOICES as readonly unknown[]).includes(minutes);
}

export { pauseActive, pauseEndsAt, phoneAppPause, type PauseRow } from './pause-state';

/** Marks the transaction as a 5D pause writer, so conversations_pause_reset keeps its until and author. */
export async function markExplicitPause(tx: TenantTransaction): Promise<void> {
  await tx.$queryRaw`SELECT set_config('app.pause_explicit', 'on', true)`;
}

function targetSql(accountId: string, target: PauseTarget): Prisma.Sql {
  if (target.conversationId !== undefined) {
    if (!UUID.test(target.conversationId)) throw new AutomationPauseError('invalid_pause');
    return Prisma.sql`account_id=${accountId}::uuid AND id=${target.conversationId}::uuid`;
  }
  if (typeof target.contactId !== 'string' || !UUID.test(target.contactId)) throw new AutomationPauseError('invalid_pause');
  return Prisma.sql`account_id=${accountId}::uuid AND contact_id=${target.contactId}::uuid`;
}

/**
 * SQL: the AI answers in this chat's channel. `c`: the conversations row. Messenger (v2.3-g) only while its server switch and the
 * workspace's are on and an agent was chosen for the chat's Page: a chat nothing answers keeps its person.
 */
const aiAnswersSql = (accountId: string, c: Prisma.Sql): Prisma.Sql => Prisma.sql`EXISTS (SELECT 1 FROM ai_configs a WHERE a.account_id=${accountId}::uuid AND a.is_active
  AND CASE ${c}.channel WHEN 'instagram' THEN a.instagram_auto_reply_enabled WHEN 'webchat' THEN a.webchat_auto_reply_enabled
    WHEN 'messenger' THEN ${messengerAutomationEnabled()}::boolean AND a.messenger_auto_reply_enabled AND EXISTS (SELECT 1 FROM ai_agent_account_bindings b
      WHERE b.account_id=${accountId}::uuid AND b.messenger_page_id=${c}.messenger_page_id AND b.enabled)
    ELSE a.auto_reply_enabled END)`;

const run = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>, tx?: TenantTransaction): Promise<T> =>
  tx ? op(tx) : withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

/**
 * Pauses automated replies for one conversation or all of a contact's
 * conversations, for `minutes` (a PAUSE_MINUTES_CHOICES value) or until
 * resumed, recording who paused. Tenant-scoped by account id; returns how many
 * conversations it paused (0 when the target is not this workspace's).
 */
export async function pauseAutomations(accountId: string, input: PauseInput, tx?: TenantTransaction): Promise<number> {
  if (!isPauseChoice(input.minutes)) throw new AutomationPauseError('invalid_pause');
  if (input.byUserId !== null && !UUID.test(input.byUserId)) throw new AutomationPauseError('invalid_pause');
  const where = targetSql(accountId, input);
  const until = pauseEndsAt(input.minutes);
  return run(accountId, async (t) => {
    await markExplicitPause(t);
    return t.$executeRaw(Prisma.sql`UPDATE conversations SET bot_paused=true, bot_paused_until=${until}::timestamptz,
      bot_paused_by=${input.byUserId}::uuid, updated_at=now() WHERE ${where}`);
  }, tx);
}

/**
 * Resumes automated replies (and the AI auto-reply, as the inbox's resume
 * button always did). Returns how many conversations it touched.
 */
export async function resumeAutomations(accountId: string, input: ResumeInput, tx?: TenantTransaction): Promise<number> {
  const where = targetSql(accountId, input);
  return run(accountId, (t) => t.$executeRaw(Prisma.sql`UPDATE conversations SET bot_paused=false, ai_autoreply_disabled=false,
    bot_paused_until=NULL, bot_paused_by=NULL, updated_at=now() WHERE ${where}`), tx);
}

/**
 * A member's Resume. Where the AI answers this channel it also hands the chat back to the AI, like "Resume AI":
 * the AI never answers an assigned chat, so the assignment is released and its reply count starts again.
 * Without AI on the channel the assignment stays. Flows use resumeAutomations and never unassign anyone;
 * clearExpiredPause does the same release for a timed pause that ends by itself, if its author still holds the chat.
 */
export async function resumeFromInbox(accountId: string, input: ResumeInput, tx: TenantTransaction): Promise<void> {
  await resumeAutomations(accountId, input, tx);
  await tx.$executeRaw(Prisma.sql`UPDATE conversations SET assigned_agent_id=NULL, ai_reply_count=0, ai_handoff_summary=NULL
    WHERE ${targetSql(accountId, input)} AND ${aiAnswersSql(accountId, Prisma.sql`conversations`)}`);
}

/**
 * v3.0-a: gives chats a member just resolved back to the bot, as resumeFromInbox does for one: automated replies are
 * unpaused, and where the AI answers the chat's channel the assignee is released and the reply count starts again.
 * Without AI on the channel the assignee stays. It sends and queues nothing itself: the bot answers from the next inbound
 * message on. As after Resume, what the pause was holding goes on: a sequence sends its next step, and a flow run that was
 * still waiting (a team reply on WhatsApp or Instagram already ended it) continues. Pass the ids the resolve changed (their visibility is already checked). Returns the chats it changed.
 */
export async function handBackOnResolve(tx: TenantTransaction, accountId: string, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const ai = aiAnswersSql(accountId, Prisma.sql`c`);
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`UPDATE conversations c SET bot_paused=false, ai_autoreply_disabled=false,
      bot_paused_until=NULL, bot_paused_by=NULL,
      assigned_agent_id=CASE WHEN ${ai} THEN NULL ELSE c.assigned_agent_id END,
      ai_reply_count=CASE WHEN ${ai} THEN 0 ELSE c.ai_reply_count END,
      ai_handoff_summary=CASE WHEN ${ai} THEN NULL ELSE c.ai_handoff_summary END, updated_at=now()
    WHERE c.account_id=${accountId}::uuid AND c.id = ANY(${[...ids]}::uuid[]) AND c.status='closed'
      AND (c.bot_paused OR c.ai_autoreply_disabled
        OR (${ai} AND (c.assigned_agent_id IS NOT NULL OR c.ai_reply_count <> 0 OR c.ai_handoff_summary IS NOT NULL)))
    RETURNING c.id::text AS id`);
  return rows.map((row) => row.id);
}

/**
 * Puts back a pause with an end that was lifted only to start something (withBotHandedBack), when the start did not
 * happen. Only while the chat is untouched since then (`since`, its updated_at as PostgreSQL wrote it).
 */
export async function restoreTimedPause(accountId: string, conversationId: string,
  pause: { until: string; byUserId: string | null; since: string }): Promise<void> {
  await run(accountId, async (t) => {
    await markExplicitPause(t);
    await t.$executeRaw`UPDATE conversations SET bot_paused=true, bot_paused_until=${pause.until}::timestamptz,
        bot_paused_by=${pause.byUserId}::uuid, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND NOT bot_paused AND updated_at=${pause.since}::timestamptz`;
  });
}

/**
 * Clears a pause whose time has passed, so code that reads bot_paused directly
 * sees it resumed. Idempotent; a pause that is still running, or one until
 * resumed, is untouched. Returns whether it cleared one.
 *
 * It also releases the assignment as resumeFromInbox does (the AI never answers
 * an assigned chat), when the chat is still assigned to the member who started
 * the pause (their reply, or the pause control), the AI answers this channel and
 * no teammate has written since the pause ended. Anyone else holding the chat was
 * given it by a manager, a rule or an automation, and a pause with no author (a
 * flow, an automation, the phone app) says nothing about the assignment: both keep it. A chat with the AI switched off (an AI handoff,
 * a flow's Assign step) keeps its person: the AI would stay silent there.
 */
export async function clearExpiredPause(accountId: string, conversationId: string, tx?: TenantTransaction): Promise<boolean> {
  const release = Prisma.sql`(c.assigned_agent_id=c.bot_paused_by AND NOT c.ai_autoreply_disabled
    AND ${aiAnswersSql(accountId, Prisma.sql`c`)}
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=c.id
      AND m.sender_type='agent' AND m.created_at > c.bot_paused_until))`;
  const cleared = await run(accountId, (t) => t.$executeRaw(Prisma.sql`UPDATE conversations c SET bot_paused=false, updated_at=now(),
      assigned_agent_id=CASE WHEN ${release} THEN NULL ELSE c.assigned_agent_id END,
      ai_reply_count=CASE WHEN ${release} THEN 0 ELSE c.ai_reply_count END,
      ai_handoff_summary=CASE WHEN ${release} THEN NULL ELSE c.ai_handoff_summary END
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.bot_paused
      AND c.bot_paused_until IS NOT NULL AND c.bot_paused_until <= now()`), tx);
  return cleared > 0;
}

/**
 * The agent stepping in, inside the send's own transaction: automated replies
 * pause for the workspace's agent_reply_pause_minutes, or until resumed when
 * that is unset (the behaviour before Stage 5). A pause until resumed that is
 * already in place stays so, and a running timed pause is never shortened.
 */
export async function pauseForAgentReply(tx: TenantTransaction, accountId: string, conversationId: string,
  userId: string | null): Promise<void> {
  await markExplicitPause(tx);
  await tx.$executeRaw`UPDATE conversations c SET bot_paused=true,
      bot_paused_until=CASE
        WHEN c.bot_paused AND c.bot_paused_until IS NULL THEN NULL
        ELSE (SELECT CASE WHEN s.agent_reply_pause_minutes IS NULL THEN NULL
          ELSE GREATEST(now() + make_interval(mins => s.agent_reply_pause_minutes),
            CASE WHEN c.bot_paused THEN c.bot_paused_until END) END
          FROM (SELECT (SELECT agent_reply_pause_minutes FROM workspace_inbox_settings
            WHERE account_id=${accountId}::uuid) AS agent_reply_pause_minutes) s)
      END,
      bot_paused_by=CASE WHEN c.bot_paused AND c.bot_paused_until IS NULL THEN c.bot_paused_by ELSE ${userId}::uuid END,
      updated_at=now()
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
}

/** A POST /api/inbox/pause body after validation. */
export interface PauseRequest {
  conversationId: string;
  action: 'pause' | 'resume';
  minutes: number | null;
  scope: 'conversation' | 'contact';
}

/** Validates a POST /api/inbox/pause body; null when anything is off. Pure. */
export function parsePauseRequest(body: unknown): PauseRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const conversationId = input.conversation_id;
  const action = input.action;
  const minutes = input.minutes === undefined ? null : input.minutes;
  const scope = input.scope === undefined ? 'conversation' : input.scope;
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;
  if (action !== 'pause' && action !== 'resume') return null;
  if (scope !== 'conversation' && scope !== 'contact') return null;
  if (action === 'pause' && !isPauseChoice(minutes)) return null;
  return { conversationId, action, minutes: action === 'pause' ? (minutes as number | null) : null, scope };
}

/** pauseForAgentReply in its own worker transaction, for send paths without one. */
export async function pauseForAgentReplyNow(accountId: string, conversationId: string, userId: string | null): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => pauseForAgentReply(tx, accountId, conversationId, userId), getWorkerPrisma());
}
