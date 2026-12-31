// A07 (170): how active one contact is, for the contact page and the chat's side panel: when they last wrote, and counts of
// the last 90 days. Worked out when asked for, nothing is stored. Only the chats this member may see count, by the Inbox's
// own rule (conversationVisible), and messages hidden from the team as in the chat.
//
// It runs on the worker connection with the member's own id and live role, because the record of AI hand-overs
// (ai_reply_events) is readable for admins only: the member gets the number, never a row. The caller has checked that the
// contact is in the workspace. The counts are an extra: on a time-out or a fault the answer is null and the page goes on.
import { conversationVisible, messageNotHidden } from '@/lib/inbox/visibility-sql';
import { AI_RETENTION } from '@/lib/ai/retention';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';

/** The counted days: as long as the record of AI hand-overs is kept. */
export const ACTIVITY_DAYS = AI_RETENTION.replyEventDays;
/** Active: the customer wrote within this many days. */
export const ACTIVE_DAYS = 30;
const STATEMENT_TIMEOUT_MS = 2_000;

export interface ContactActivityStats {
  /** 'none': the customer has not written in a chat this member may see. */
  status: 'active' | 'inactive' | 'none';
  /** The customer's newest message, of any age. */
  last_wrote_at: string | null;
  /** 'active' means they wrote within this many days. */
  active_days: number;
  /** The days the four counts cover. */
  days: number;
  templates_sent: number;
  /** Everything sent that is not a template. Messages that failed or are still being sent count in neither. */
  messages_sent: number;
  messages_received: number;
  /** Times the AI or a flow handed the chat to a person. */
  handed_over: number;
}

export async function contactActivityStats(ctx: TenantContext, contactId: string): Promise<ContactActivityStats | null> {
  // No role would read as the worker itself, which sees every chat.
  if (!ctx.userId || !ctx.role) return null;
  const a = ctx.accountId;
  try {
    return await withTenant({ accountId: a, userId: ctx.userId, role: ctx.role }, async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
      // The contact's chats are picked first (own): in one step PostgreSQL asks the visibility rule for every chat of the
      // workspace, 1.5 s with 50,000 chats instead of 5 ms.
      const [row] = await tx.$queryRaw<{
        last_wrote_at: Date | null; active: boolean | null; templates: number; sent: number; received: number; handed_over: number;
      }[]>`
        WITH own AS MATERIALIZED (
          SELECT * FROM conversations WHERE account_id=${a}::uuid AND contact_id=${contactId}::uuid),
        chats AS MATERIALIZED (SELECT c.id FROM own c WHERE ${conversationVisible('c')}),
        counted AS (
          SELECT count(*) FILTER (WHERE m.sender_type='customer')::int AS received,
            count(*) FILTER (WHERE m.sender_type<>'customer' AND m.status IN ('sent','delivered','read') AND m.content_type='template')::int AS templates,
            count(*) FILTER (WHERE m.sender_type<>'customer' AND m.status IN ('sent','delivered','read') AND m.content_type<>'template')::int AS sent
          FROM chats JOIN messages m ON m.account_id=${a}::uuid AND m.conversation_id=chats.id
            AND m.created_at >= now() - make_interval(days => ${ACTIVITY_DAYS}::int)${messageNotHidden('m')}),
        wrote AS (
          SELECT max(newest.created_at) AS at FROM chats CROSS JOIN LATERAL (
            SELECT m.created_at FROM messages m
            WHERE m.account_id=${a}::uuid AND m.conversation_id=chats.id AND m.sender_type='customer'${messageNotHidden('m')}
            ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT 1) newest)
        SELECT wrote.at AS last_wrote_at, wrote.at >= now() - make_interval(days => ${ACTIVE_DAYS}::int) AS active,
          counted.templates, counted.sent, counted.received,
          ((SELECT count(*) FROM chats JOIN ai_reply_events e ON e.account_id=${a}::uuid AND e.conversation_id=chats.id
              WHERE e.outcome='handed_off' AND e.created_at >= now() - make_interval(days => ${ACTIVITY_DAYS}::int))
            + (SELECT count(*) FROM chats JOIN flow_runs r ON r.account_id=${a}::uuid AND r.conversation_id=chats.id
              WHERE r.status='handed_off' AND r.ended_at >= now() - make_interval(days => ${ACTIVITY_DAYS}::int)))::int AS handed_over
        FROM counted CROSS JOIN wrote`;
      return {
        status: !row.last_wrote_at ? 'none' : row.active ? 'active' : 'inactive',
        last_wrote_at: row.last_wrote_at?.toISOString() ?? null,
        active_days: ACTIVE_DAYS,
        days: ACTIVITY_DAYS,
        templates_sent: row.templates,
        messages_sent: row.sent,
        messages_received: row.received,
        handed_over: row.handed_over,
      };
    }, getWorkerPrisma(), { timeoutMs: 5_000 });
  } catch (error) {
    // The code only: an error's text can hold values.
    console.error('[contacts] activity counts failed', (error as { code?: unknown }).code ?? 'unknown');
    return null;
  }
}
