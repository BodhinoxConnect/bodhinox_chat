// A run parked only because its send must wait: a comment DM for a free slot under the owner's hourly limit (igp-b), or a
// marketing template for quiet hours to end (ie-a). Not a delay step, so the customer's messages are not consumed. Defined once, for the engine (isLimitWait) and for SQL (limitWaitRun), in its own file so code outside
// the engine can use it. The two must agree: comment-flow.integration.test.ts compares them.
import { Prisma } from "@prisma/client";
import type { FlowRunRow } from "./types";

/**
 * The run variable naming the delay that is such a wait, as "<run id>:<transition_seq>". Set in the write that parks
 * the run, so a later, ordinary delay never matches it. The run id is needed because a Connect flow step copies the
 * variables into the next run, whose transition_seq starts again at 0.
 */
export const LIMIT_WAIT_VAR = "ig_limit_wait";
export const limitWaitMark = (runId: string, seq: number): string => `${runId}:${seq}`;

export const isLimitWait = (run: Pick<FlowRunRow, "id" | "vars" | "transition_seq" | "delay_until">): boolean =>
  Boolean(run.delay_until) && run.vars?.[LIMIT_WAIT_VAR] === limitWaitMark(run.id, run.transition_seq ?? 0);

/** isLimitWait for a `flow_runs r` row in SQL. Never NULL. */
export const limitWaitRun = Prisma.sql`(r.delay_until IS NOT NULL
  AND COALESCE(r.vars->>${LIMIT_WAIT_VAR}::text = r.id::text || ':' || r.transition_seq::text, false))`;
