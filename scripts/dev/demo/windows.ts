// Demo data, open windows: moves the last customer message of every WhatsApp and Instagram chat, and
// the replies after it, into the last 10 hours, so each 24-hour window is open for at least 14 more.
// Earlier messages keep their dates. The windows close again with time: run it again to reopen them.
//
//   npx tsx scripts/dev/seed-demo.ts <owner-email> windows
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  // No triggers: moving a date must not queue events, webhooks or notifications.
  await db.query("SET LOCAL session_replication_role = 'replica'");
  // Chats keep their order: the newest wrote 5 minutes ago, the oldest 10 hours ago.
  await db.query(`CREATE TEMP TABLE demo_windows ON COMMIT DROP AS
    SELECT id, last_at, $2::timestamptz - interval '5 minutes'
      - interval '595 minutes' * (row_number() OVER (ORDER BY last_message_at DESC NULLS LAST, id) - 1) / count(*) OVER () AS target
    FROM (SELECT c.id, c.last_message_at, (SELECT max(m.created_at) FROM messages m
        WHERE m.account_id = c.account_id AND m.conversation_id = c.id AND m.sender_type = 'customer') AS last_at
      FROM conversations c WHERE c.account_id = $1 AND c.channel IN ('whatsapp', 'instagram')) x
    WHERE last_at IS NOT NULL`, [ctx.accountId, ctx.now]);
  // The replies follow within four minutes, in the order they had.
  await db.query(`WITH moved AS (
      SELECT m.id, w.target + interval '4 minutes' * (row_number() OVER t - 1) / count(*) OVER (PARTITION BY m.conversation_id) - m.created_at AS by
      FROM messages m JOIN demo_windows w ON w.id = m.conversation_id
      WHERE m.account_id = $1 AND m.created_at >= w.last_at
      WINDOW t AS (PARTITION BY m.conversation_id ORDER BY m.created_at, m.arrival_sequence))
    UPDATE messages m SET created_at = m.created_at + moved.by, sent_at = m.sent_at + moved.by,
      delivered_at = m.delivered_at + moved.by, read_at = m.read_at + moved.by
    FROM moved WHERE m.account_id = $1 AND m.id = moved.id`, [ctx.accountId]);
  // A first reply still owed is due soon instead of weeks ago.
  await db.query(`UPDATE conversations c SET
      last_message_at = (SELECT max(m.created_at) FROM messages m WHERE m.account_id = c.account_id AND m.conversation_id = c.id),
      first_response_due_at = CASE WHEN c.first_responded_at IS NULL AND c.first_response_due_at < $2 THEN $2::timestamptz + interval '3 hours' ELSE c.first_response_due_at END,
      resolved_at = CASE WHEN c.resolved_at IS NOT NULL THEN greatest(c.resolved_at, w.target + interval '4 minutes') END
    FROM demo_windows w WHERE c.account_id = $1 AND c.id = w.id`, [ctx.accountId, ctx.now]);
}
