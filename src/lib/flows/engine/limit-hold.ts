// Backlog 262: a flow step that messages an Instagram customer waits while Instagram limits the account (lib/instagram/send-limits.ts)
// instead of being sent into the limit. The wait is an ordinary delay of the run: no worker sleeps, the chat still belongs to the bot
// (no routing, away message, rule or AI answers in between), and the 24-hour window is checked again when it ends, so a run that waited
// too long ends with window_closed in its log. Nothing happens here with the switch off.
//
// Not parked, on purpose:
//   - a repeated question and the flow's "I did not understand" message: the question is still on the customer's screen and still open.
//     Parking would close it, and a right answer given meanwhile would be lost.
//   - a payment link Instagram refused: running the step again would make a second payable link. The step waits before it makes one.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { chatPausedUntil, heldByLimit, RATE_PAUSE_MS } from '@/lib/instagram/send-limits';
import { runChannel } from '../channel-send';
import { likePrefix } from '../replay';
import type { FlowNodeRow, FlowRunRow } from '../types';
import { scheduleDelay } from './control';
import { type AdminClient, logEvent } from './run';

type Stopped = { outcome: 'advanced' | 'completed' };

/** The step ended here for now (it waits for a limit) or for good (nothing to send); advanceFromNodeKey returns this outcome. */
export class StepStoppedError extends Error {
  constructor(readonly stopped: Stopped) { super('Step stopped'); this.name = 'StepStoppedError'; }
}

/** A follow-up of an AI step that waits: the answers the step gave before it, and the intent key of its answer. */
export interface FollowUp { turns: number; intentKey: string }

/** Run variable of such a wait: "<run id>:<transition_seq>:<turns>" (a Connect flow step copies variables, so the run is named). */
const FOLLOW_UP_VAR = 'ig_limit_turn';
export const waitedFollowUp = (run: FlowRunRow, seq: number): number | null => {
  const [id, at, turns] = String(run.vars?.[FOLLOW_UP_VAR] ?? '').split(':');
  return id === run.id && at === String(seq) && /^\d+$/.test(turns ?? '') ? Number(turns) : null;
};

/**
 * This visit of the step already sent, or may have sent. Waiting moves the run on and gives the step a new intent, so after a crash the
 * person would get the message twice: such a step always goes on under its own intent. An AI answer that was only written does not count.
 */
async function tried(run: FlowRunRow, node: FlowNodeRow, followUp?: FollowUp): Promise<boolean> {
  const step = `${run.id}:${node.node_key}`, seq = run.transition_seq ?? 0;
  // A follow-up asks only about its own answer: the step's earlier ones went out in this same visit.
  const visit = followUp ? Prisma.empty : Prisma.sql`idempotency_key LIKE ${likePrefix(`${run.account_id}:flow:${step}:${seq}:`)} OR`;
  const rows = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid AND status<>'failed' AND idempotency_key NOT LIKE '%:generation'
      AND (${visit} idempotency_key=${`${run.account_id}:${followUp?.intentKey ?? `flow-ai-goal:${step}:entry:${seq}`}`}) LIMIT 1`, getWorkerPrisma());
  return rows.length > 0;
}

async function park(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, until: Date, followUp?: FollowUp): Promise<Stopped> {
  await logEvent(db, run.id, 'limit_reached', node.node_key, { reason: 'instagram_limit_wait' });
  const vars = followUp ? { [FOLLOW_UP_VAR]: `${run.id}:${(run.transition_seq ?? 0) + 1}:${followUp.turns}` } : undefined;
  const scheduled = await scheduleDelay(db, run, node, Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)), false, vars);
  return { outcome: scheduled === 'failed' ? 'completed' : 'advanced' };
}

/** Before a step that messages the customer: null when it may go now, else the run waits. */
export async function holdForLimit(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, followUp?: FollowUp): Promise<Stopped | null> {
  const until = run.conversation_id ? await chatPausedUntil(run.account_id, run.conversation_id) : null;
  return until && !(await tried(run, node, followUp)) ? park(db, run, node, until, followUp) : null;
}

/**
 * For a step that only reports "not sent" (AI reply, shop link): when the account is limited now, that is the likely reason, so the step
 * waits and runs again (StepStoppedError). Any other reason shows itself again then.
 */
export async function parkIfPaused(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, followUp?: FollowUp): Promise<void> {
  const stopped = await holdForLimit(db, run, node, followUp);
  if (stopped) throw new StepStoppedError(stopped);
}

/** After a step's send failed: throws StepStoppedError when it was refused only for a limit, so the step runs again later. */
export async function parkAfterLimit(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, error: unknown): Promise<void> {
  // The same error class and codes also come from WhatsApp and Messenger: their steps end as before.
  if (!heldByLimit(error) || !run.conversation_id || (await runChannel(run)) !== 'instagram' || await tried(run, node)) return;
  const until = await chatPausedUntil(run.account_id, run.conversation_id) ?? new Date(Date.now() + RATE_PAUSE_MS);
  throw new StepStoppedError(await park(db, run, node, until));
}
