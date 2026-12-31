// "Ask to follow" (v3.3-b): what a follow gate adds to a condition step while IG_FOLLOW_GATE_V2_ENABLED is on. A person seen
// following in the last 30 days passes without asking Meta, and after N tries anyone passes. Every other condition, and
// every gate while the switch is off, is evaluated as before.
import { igFollowGateV2Enabled } from "@/lib/instagram/config";
import { seenFollowingRecently } from "@/lib/instagram/profile";
import { runChannel } from "../channel-send";
import { followMaxTries, isFollowGate } from "../conditions";
import type { ConditionNodeConfig, FlowNodeRow, FlowRunRow } from "../types";
import { errorDetail, setRunVars } from "./commerce";
import { evaluateConditionNode } from "./crm";
import { type AdminClient, logEvent } from "./run";

/** The step's count, kept in the run as "<run id>:<transition_seq>:<tries>": Connect flow copies the variables into the next run, where nobody tried yet. */
export const followTriesVar = (nodeKey: string): string => `_follow_tries:${nodeKey}`;

/**
 * How often the customer came back to the step without following. The first arrival is not a try, and arriving again at the
 * same point of the run (a repeated job) counts once. A count that cannot be saved is not lost: the person is asked again.
 */
async function countTry(db: AdminClient, run: FlowRunRow, nodeKey: string): Promise<number> {
  const key = followTriesVar(nodeKey);
  const seq = run.transition_seq ?? 0;
  const [runId, at, before] = String(run.vars[key] ?? "").split(":");
  const returned = runId === run.id;
  if (returned && Number(at) === seq) return Number(before);
  const tries = returned ? Number(before) + 1 : 0;
  try {
    await setRunVars(db, run, { [key]: `${run.id}:${seq}:${tries}` });
  } catch (err) {
    await logEvent(db, run.id, "error", nodeKey, { reason: "follow_try_not_counted", detail: errorDetail(err) });
  }
  return tries;
}

/** A condition step's result, and why a follow gate passed without a live "follows" (shown in the run history). */
export async function evaluateConditionStep(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<{
  holds: boolean; reason?: "follow_remembered" | "follow_gate_sent_anyway";
}> {
  const cfg = node.config as unknown as ConditionNodeConfig;
  const gate = igFollowGateV2Enabled() && isFollowGate(cfg) && run.conversation_id !== null && (await runChannel(run)) === "instagram";
  if (gate && cfg.follow_remember === true && await seenFollowingRecently(run.account_id, run.conversation_id!)) return { holds: true, reason: "follow_remembered" };
  if (await evaluateConditionNode(db, run, cfg)) return { holds: true };
  const max = gate ? followMaxTries(cfg) : null;
  return max !== null && await countTry(db, run, node.node_key) >= max ? { holds: true, reason: "follow_gate_sent_anyway" } : { holds: false };
}
