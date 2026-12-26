// Flow engine, "Skip if we already know the answer" on an Ask question step (A05, 126). Nothing here logs the stored value.
import { runChannel } from "../channel-send";
import { flowExtraStepsEnabled } from "../extra-steps-flag";
import { normalizeCollectedInput } from "../input-validation";
import type { CollectInputNodeConfig, FlowNodeRow, FlowRunRow } from "../types";
import { setRunVars } from "./commerce";
import { conditionSubject } from "./crm";
import { isDateAnswerNode, knownDateFor } from "./date-step";
import { type AdminClient, logEvent } from "./run";

/** Marks a visited step. Its value is the run id: a Connect flow step copies the variables into the next run, where the step is new. */
export const knownVisitVar = (nodeKey: string): string => `_known:${nodeKey}`;

/** What the step would store for the value in its "save answer to" field, or null when there is none or it would be refused. */
async function knownAnswer(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, cfg: CollectInputNodeConfig): Promise<Record<string, string> | null> {
  const saveTo = cfg.save_to;
  if (!cfg.var_key || !run.contact_id || !saveTo || (saveTo.target !== "contact_field" && saveTo.target !== "custom_field")) return null;
  const stored = await conditionSubject(db, run, { subject: saveTo.target, subject_key: saveTo.key, operator: "present" });
  if (!stored) return null;
  if (isDateAnswerNode(node)) {
    const date = await knownDateFor(run, node, stored);
    return date && { [cfg.var_key]: date.day, [`${cfg.var_key}_text`]: date.text };
  }
  const value = await normalizeCollectedInput(stored, cfg);
  return value === null ? null : { [cfg.var_key]: value };
}

/**
 * True when the question is skipped: the known answer is in the run's variables and the run goes to the next step.
 * Only the first visit of the step in a run may skip, so "Is this right?" "No" gets the question. The visit and the
 * answer are saved in one write; when that or the lookup fails, the question is asked as usual.
 */
export async function skipKnownAnswer(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  const cfg = node.config as unknown as CollectInputNodeConfig;
  if (node.node_type !== "collect_input" || cfg.skip_if_known !== true) return false;
  const visit = knownVisitVar(node.node_key);
  if (run.vars[visit] === run.id) return false;
  try {
    const known = flowExtraStepsEnabled() && (await runChannel(run)) !== "webchat" ? await knownAnswer(db, run, node, cfg) : null;
    await setRunVars(db, run, { ...known, [visit]: run.id });
    if (!known) return false;
  } catch {
    await logEvent(db, run.id, "error", node.node_key, { reason: "known_answer_failed" });
    return false;
  }
  await logEvent(db, run.id, "node_entered", node.node_key, { skipped: true, reason: "already_known" });
  return true;
}
