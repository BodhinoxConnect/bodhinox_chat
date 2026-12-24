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
// Nothing here logs; the run event carries only the index.
import { withTenant } from "@/lib/db/tenant";
import { getWorkerPrisma } from "@/lib/db/prisma";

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
