import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { notifyHandoffUnassigned } from '@/lib/notifications/emit';
import { readInboxSettings } from './inbox-settings';
import { routedContactOwner } from './owner-route';
import { notSpamSql } from './spam/config';

/**
 * v1.1-d: tell the team when the AI hands a chat over and nobody is assigned.
 *
 * pauseConversationForStaff (src/lib/ai/handoff.ts) calls alertHandoffUnassigned
 * after its update when no handoff agent was assigned. Whether that call really
 * paused the chat is decided here, in SQL: the alert goes out only while the row
 * still carries the exact ai_handoff_at it wrote, nobody is assigned and the AI
 * and bot are paused. A guarded update that matched no row (a person already owns
 * the chat) leaves another ai_handoff_at, so nothing is sent.
 *
 * In the same worker transaction it queues one 'inbox.handoff_reminder' job,
 * handoff_reminder_minutes later (0 = off), deduplicated per handoff. The job
 * reminds the team once if the chat is still open, unassigned, unanswered by a
 * person and paused by this handoff. No re-queue: exactly one reminder per handoff.
 *
 * A03 (233): while new chats go to the contact's owner and this contact has one, the routing that follows the hand-off usually
 * gives them the chat. The alert then waits HANDOFF_ROUTING_SECONDS in a job of the same type (payload `alert`) and goes out only
 * if nobody has the chat by then.
 *
 * Logs ids only, never the contact name, title or body.
 */

export const HANDOFF_REMINDER_JOB = 'inbox.handoff_reminder';

/** Longer than the burst wait of an AI answer and the routing after it. */
export const HANDOFF_ROUTING_SECONDS = 30;

export interface HandoffReminderPayload {
  conversationId: string;
  /** conversations.ai_handoff_at the reminder belongs to (ISO, ms precision). */
  handoffAt: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isHandoffAt = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 40 && Number.isFinite(Date.parse(value));

/**
 * Alert the team about an unassigned handoff and queue its one reminder. `routed`: called from the waiting job. Otherwise
 * never throws: a failure is logged with the conversation id only and returns 'skipped'.
 */
export async function alertHandoffUnassigned(input: {
  accountId: string; conversationId: string; contactId: string; handoffAt: string;
}, routed = false): Promise<'alerted' | 'waiting' | 'skipped'> {
  if (!isUuid(input.accountId) || !isUuid(input.conversationId) || !isUuid(input.contactId) || !isHandoffAt(input.handoffAt)) {
    return 'skipped';
  }
  const handoffAt = new Date(input.handoffAt);
  try {
    return await withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM conversations
        WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid AND contact_id=${input.contactId}::uuid
          AND ai_handoff_at=${handoffAt} AND assigned_agent_id IS NULL AND NOT (${routed} AND status='closed') AND bot_paused AND ai_autoreply_disabled ${notSpamSql('conversations')}`;
      if (!rows.length) return 'skipped' as const;
      if (!routed && await routedContactOwner(tx, input.accountId, input.conversationId)) {
        const payload = { conversationId: input.conversationId, contactId: input.contactId, handoffAt: input.handoffAt, alert: true };
        await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
          VALUES(${HANDOFF_REMINDER_JOB},${input.accountId}::uuid,${JSON.stringify(payload)}::jsonb,
            ${`handoff-alert:${input.conversationId}:${handoffAt.getTime()}`},now() + make_interval(secs => ${HANDOFF_ROUTING_SECONDS}::integer),3)
          ON CONFLICT(dedupe_key) DO NOTHING`;
        return 'waiting' as const;
      }
      await notifyHandoffUnassigned(tx, { ...input, reminder: false });
      const settings = await readInboxSettings(tx, input.accountId);
      const minutes = settings.handoff_reminder_minutes;
      if (minutes > 0) {
        const payload: HandoffReminderPayload = { conversationId: input.conversationId, handoffAt: input.handoffAt };
        const dedupeKey = `handoff-reminder:${input.conversationId}:${handoffAt.getTime()}`;
        await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
          VALUES(${HANDOFF_REMINDER_JOB},${input.accountId}::uuid,${JSON.stringify(payload)}::jsonb,${dedupeKey},
            now() + make_interval(mins => ${minutes}::integer),3)
          ON CONFLICT(dedupe_key) DO NOTHING`;
      }
      return 'alerted' as const;
    }, getWorkerPrisma());
  } catch (error) {
    // In its own job a failure is retried; nobody else would tell the team.
    if (routed) throw error;
    console.error('[notifications] handoff alert failed', { conversationId: input.conversationId });
    return 'skipped';
  }
}

export function parseHandoffReminderPayload(payload: Record<string, unknown>): HandoffReminderPayload {
  const { conversationId, handoffAt } = payload ?? {};
  if (!isUuid(conversationId) || !isHandoffAt(handoffAt)) throw new Error('Invalid handoff reminder job contract');
  return { conversationId, handoffAt };
}

/**
 * The 'inbox.handoff_reminder' job. 'stale' when the chat is gone, closed
 * (a 'pending' chat is still reminded: pending is the inbox's own "waiting for
 * the team" state, set by flow hand-offs),
 * assigned, answered by a person since the handoff, handed over again (a newer
 * handoff has its own reminder) or a person turned the AI back on; 'off' when
 * the workspace set the reminder to 0 after it was queued. Database errors
 * propagate so the job retries; the notification dedupe key makes a retry a no-op.
 */
export async function runHandoffReminder(accountId: string, raw: Record<string, unknown>): Promise<'reminded' | 'stale' | 'off' | 'alerted' | 'skipped' | 'waiting'> {
  const job = parseHandoffReminderPayload(raw);
  // The first alert, held back while routing could still give the chat to the contact's owner.
  if (raw.alert === true) return alertHandoffUnassigned({ accountId, ...job, contactId: String(raw.contactId) }, true);
  const handoffAt = new Date(job.handoffAt);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{
      status: string; assigned_agent_id: string | null; contact_id: string; ai_autoreply_disabled: boolean;
      same: boolean | null; answered: boolean;
    }[]>`
      SELECT c.status, c.assigned_agent_id::text AS assigned_agent_id, c.contact_id::text AS contact_id,
        c.ai_autoreply_disabled, (c.ai_handoff_at = ${handoffAt}) AS same,
        EXISTS(SELECT 1 FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
          AND m.sender_type='agent' AND m.created_at >= ${handoffAt}) AS answered
      FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.id=${job.conversationId}::uuid ${notSpamSql('c')} FOR UPDATE OF c`;
    const row = rows[0];
    if (!row || row.status === 'closed' || row.assigned_agent_id || row.same !== true || row.answered || !row.ai_autoreply_disabled) {
      return 'stale' as const;
    }
    const settings = await readInboxSettings(tx, accountId);
    if (settings.handoff_reminder_minutes <= 0) return 'off' as const;
    await notifyHandoffUnassigned(tx, {
      accountId, conversationId: job.conversationId, contactId: row.contact_id, handoffAt: job.handoffAt, reminder: true,
    });
    return 'reminded' as const;
  }, getWorkerPrisma());
}
