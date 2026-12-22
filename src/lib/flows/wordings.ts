// v2.4-i: picks which wording of a DM step to send (server only; DM_VARIATIONS_ENABLED, default off).
//
// Round robin per step: flow_wording_cursors holds one counter per (workspace, flow, step), advanced by a
// single atomic upsert (the row lock gives concurrent runs their own values). It cycles 0..59, and 60 divides
// evenly by 1 to 5 wordings, so the rotation stays exact.
//
// Same text on retry (master plan 10.1): the chosen index is stored on the send's outbound intent
// (dispatchOnce, through withIntentVariant). Before advancing the counter the pick looks for that stored
// index under the same intent key, or under its needs-review "send again" copy ('<key>#reviewed:<id>'), and
// reuses it, so a rejected-then-retried send and a "send again" go out with the same words.
// Accepted edge cases: a send refused before any intent existed (Instagram window or length checks, the
// hourly guard before the claim) advanced the counter, so the next attempt may take the next wording;
// nothing was sent, so that is not a resend. With the switch turned off between attempts the first text goes.
// The run event carries only the index.
//
// Which wording works best (left-c): flow_wording_stats counts, per step and wording position, the sends and the first
// reply within 24 hours of each. A guide, not a ledger: a job that fails right after counting may count once more.
import { withTenant, type TenantTransaction } from "@/lib/db/tenant";
import { getWorkerPrisma } from "@/lib/db/prisma";
import { dmVariationsEnabled } from "./dm-variations-flag";

export { MAX_ALT_TEXTS, nodeWordings, wordingIssues } from "./wording-rules";

const CYCLE = 60; // The same 60 is written in the upsert below.

/** The intent key of a comment's private reply ('ig_private_reply:<comment_id>'), or null if the event is gone. */
export async function privateReplyIntentKey(accountId: string, eventId: string): Promise<string | null> {
  const rows = await withTenant({ accountId, role: "owner" }, (tx) => tx.$queryRaw<{ comment_id: string }[]>`
    SELECT comment_id FROM instagram_comment_events WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid`, getWorkerPrisma());
  return rows[0]?.comment_id ? `ig_private_reply:${rows[0].comment_id}` : null;
}

/** LIKE pattern for '<value>' followed by anything after a literal suffix; \ % _ in the value are escaped. */
function likePrefix(value: string, suffix: string): string {
  return `${value.replace(/[\\%_]/g, (c) => `\\${c}`)}${suffix}%`;
}

/**
 * The wording to send now. One wording (switch off, or none extra): index null and no database work.
 * Otherwise a stored choice for `intentKey` is reused; else the step's counter moves on by one.
 */
export async function pickWording(args: { accountId: string; flowId: string; nodeKey: string; intentKey: string | null; wordings: string[] }):
  Promise<{ text: string; index: number | null }> {
  const { accountId, flowId, nodeKey, intentKey, wordings } = args;
  if (wordings.length <= 1) return { text: wordings[0], index: null };
  return withTenant({ accountId, role: "owner" }, async (tx) => {
    if (intentKey) {
      const exact = `${accountId}:${intentKey}`;
      const stored = await tx.$queryRaw<{ variant_index: number }[]>`
        SELECT variant_index FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND variant_index IS NOT NULL
          AND (idempotency_key=${exact} OR idempotency_key LIKE ${likePrefix(exact, "#reviewed:")})
        ORDER BY (idempotency_key=${exact}) DESC, created_at DESC LIMIT 1`;
      const index = stored[0]?.variant_index;
      if (typeof index === "number" && index >= 0 && index < wordings.length) return { text: wordings[index], index };
    }
    const next = await tx.$queryRaw<{ next_index: number }[]>`
      INSERT INTO flow_wording_cursors(account_id,flow_id,node_key,next_index) VALUES(${accountId}::uuid,${flowId}::uuid,${nodeKey},1)
      ON CONFLICT(account_id,flow_id,node_key) DO UPDATE SET next_index=(flow_wording_cursors.next_index+1)% 60, updated_at=now()
      RETURNING next_index`;
    const picked = (Number(next[0].next_index) - 1 + CYCLE) % CYCLE;
    const index = picked % wordings.length;
    return { text: wordings[index], index };
  }, getWorkerPrisma());
}

/** One send of a wording that went out. Never throws; does nothing for a step with one wording or with the switch off. */
export async function recordWordingSend(args: { accountId: string; flowId: string; nodeKey: string; index: number | null }): Promise<void> {
  const { accountId, flowId, nodeKey, index } = args;
  if (index === null || !dmVariationsEnabled()) return;
  try {
    await withTenant({ accountId, role: "owner" }, (tx) => tx.$executeRaw`
      INSERT INTO flow_wording_stats(account_id,flow_id,node_key,variant_index,sends) VALUES(${accountId}::uuid,${flowId}::uuid,${nodeKey},${index},1)
      ON CONFLICT(account_id,flow_id,node_key,variant_index) DO UPDATE SET sends=flow_wording_stats.sends+1, updated_at=now()`, getWorkerPrisma());
  } catch {
    console.warn("[flows] wording stats", "send_not_counted");
  }
}

/**
 * A customer message, counted as a reply when it is the first one after the newest worded message sent to this contact in the
 * last 24 hours. A private reply counts only when Instagram confirmed it. Runs started over 30 days ago are not looked at
 * (the index is by start day). Never throws; does nothing with the switch off, and looks no further in a workspace that has never
 * sent a step with several wordings (every such send first moves a flow_wording_cursors row).
 */
export async function recordWordingReply(args: { accountId: string; contactId: string; conversationId: string; messageId: string }): Promise<void> {
  const { accountId, contactId, conversationId, messageId } = args;
  if (!dmVariationsEnabled()) return;
  try {
    await withTenant({ accountId, role: "owner" }, async (tx) => {
      const worded = await tx.$queryRaw<unknown[]>`SELECT 1 AS found FROM flow_wording_cursors WHERE account_id=${accountId}::uuid LIMIT 1`;
      if (worded.length) await tx.$executeRaw`
      WITH sent AS (
        SELECT r.flow_id, e.node_key, (e.payload->>'wording')::smallint AS variant_index, e.created_at
        FROM flow_runs r JOIN flow_run_events e ON e.account_id=r.account_id AND e.flow_run_id=r.id
        WHERE r.account_id=${accountId}::uuid AND r.contact_id=${contactId}::uuid AND r.started_at > now() - interval '30 days'
          AND (r.conversation_id=${conversationId}::uuid OR r.conversation_id IS NULL)
          AND e.event_type='message_sent' AND e.payload->>'wording' ~ '^[0-4]$' AND COALESCE(e.payload->>'outcome','sent')='sent'
          AND e.created_at > now() - interval '24 hours'
        ORDER BY e.created_at DESC LIMIT 1)
      INSERT INTO flow_wording_stats(account_id,flow_id,node_key,variant_index,replies)
      SELECT m.account_id, s.flow_id, s.node_key, s.variant_index, 1
      FROM sent s JOIN messages m ON m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid
        AND m.message_id=${messageId} AND m.sender_type='customer' AND m.created_at > s.created_at
      WHERE NOT EXISTS (SELECT 1 FROM messages o WHERE o.account_id=m.account_id AND o.conversation_id=m.conversation_id AND o.sender_type='customer'
        AND o.created_at > s.created_at AND (o.created_at, o.arrival_sequence) < (m.created_at, m.arrival_sequence))
      ON CONFLICT(account_id,flow_id,node_key,variant_index) DO UPDATE SET replies=flow_wording_stats.replies+1, updated_at=now()`;
    }, getWorkerPrisma());
  } catch {
    console.warn("[flows] wording stats", "reply_not_counted");
  }
}

export interface WordingStat { index: number; sends: number; replies: number }

/** The counts per step, for the flow editor; null when the flow is not this workspace's. */
export async function readWordingStats(tx: TenantTransaction, accountId: string, flowId: string): Promise<Record<string, WordingStat[]> | null> {
  const flow = await tx.$queryRaw<unknown[]>`SELECT 1 FROM flows WHERE account_id=${accountId}::uuid AND id=${flowId}::uuid`;
  if (!flow.length) return null;
  const rows = await tx.$queryRaw<{ node_key: string; variant_index: number; sends: number; replies: number }[]>`
    SELECT node_key, variant_index, sends, replies FROM flow_wording_stats
    WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid ORDER BY node_key, variant_index LIMIT 1000`;
  const stats: Record<string, WordingStat[]> = {};
  for (const row of rows) (stats[row.node_key] ??= []).push({ index: row.variant_index, sends: row.sends, replies: row.replies });
  return stats;
}
