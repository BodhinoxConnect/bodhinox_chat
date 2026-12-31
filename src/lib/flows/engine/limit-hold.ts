// Backlog 262: a flow step that messages an Instagram customer waits for its turn (lib/instagram/send-limits.ts) instead of being sent
// into a limit. The wait is the run's ordinary timer marked as a limit wait (../limit-wait.ts): no worker sleeps, the customer's messages
// are not consumed meanwhile, and the step's 24-hour window is checked again when the turn comes, so a run that waited too long ends
// with window_closed in its log. Nothing happens here with the switch off.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { instagramLimitProtectionEnabled } from '@/lib/instagram/config';
import { conversationSendTurn, heldByLimit, RATE_PAUSE_MS } from '@/lib/instagram/send-limits';
import { runChannel } from '../channel-send';
import { LIMIT_WAIT_VAR, limitWaitMark } from '../limit-wait';
import { likePrefix } from '../replay';
import type { FlowNodeRow, FlowRunRow } from '../types';
import { scheduleDelay } from './control';
import { type AdminClient, logEvent } from './run';

type Parked = { outcome: 'advanced' | 'completed' };

/** The step was refused for a limit and now waits; advanceFlow ends with this outcome. */
export class StepParkedError extends Error {
  constructor(readonly parked: Parked) { super('Step waits for an Instagram limit'); this.name = 'StepParkedError'; }
}

/**
 * This visit of the step already sent, or may have sent. Waiting moves the run on and gives the step a new intent, so after a crash the
 * person would get the message twice: such a step always goes on under its own intent.
 */
async function tried(run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  const step = `${run.id}:${node.node_key}`, seq = run.transition_seq ?? 0;
  const rows = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid AND status<>'failed'
      AND (idempotency_key LIKE ${likePrefix(`${run.account_id}:flow:${step}:${seq}:`)}
        OR idempotency_key=${`${run.account_id}:flow-ai-goal:${step}:entry:${seq}`}) LIMIT 1`, getWorkerPrisma());
  return rows.length > 0;
}

async function park(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, until: Date, again: boolean): Promise<Parked> {
  if (!again) await logEvent(db, run.id, 'limit_reached', node.node_key, { reason: 'instagram_limit_wait' });
  const scheduled = await scheduleDelay(db, run, node, Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)), true);
  return { outcome: scheduled === 'failed' ? 'completed' : 'advanced' };
}

/** Before a step that messages the customer: null when it may go now, else the run waits. `waited`: the run comes from this step's timer. */
export async function holdForLimit(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, waited: boolean): Promise<Parked | null> {
  if (!instagramLimitProtectionEnabled() || !run.conversation_id || await tried(run, node)) return null;
  const reserved = waited && run.vars?.[LIMIT_WAIT_VAR] === limitWaitMark(run.id, (run.transition_seq ?? 0) - 1);
  const until = await conversationSendTurn(run.account_id, run.conversation_id, reserved);
  return until && park(db, run, node, until, reserved);
}

/** After a step's send failed: throws StepParkedError when it was refused only for a limit, so the step runs again later. */
export async function parkAfterLimit(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, error: unknown): Promise<void> {
  // The same error class and codes also come from WhatsApp and Messenger: their steps end as before.
  if (!heldByLimit(error) || !run.conversation_id || (await runChannel(run)) !== 'instagram' || await tried(run, node)) return;
  const until = await conversationSendTurn(run.account_id, run.conversation_id) ?? new Date(Date.now() + RATE_PAUSE_MS);
  throw new StepParkedError(await park(db, run, node, until, false));
}
