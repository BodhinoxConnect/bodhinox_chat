// Backlog 254 (IG_COMMENT_SELLING_ENABLED): "Skip the opening message when a chat is already open". In a run that a comment
// started, an ig_private_reply step with skip_when_open goes straight to its next step while the person's 24-hour window is open.
// The comment's event becomes 'open_chat' (answered in the open chat), so nothing else answers it, also once the flow and its runs
// are deleted. A flow that can reach a Connect flow step after the opener never skips: the next flow's run could not go back. When the window closes before anything went out, the run goes back
// to the opener: the event is 'queued' again and gets its one private reply, and the tap continues at the step that could not
// send, so no step before it runs twice. Once a message of the run went out, or may have, there is no way back.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { instagramAutomatedWindowOpen } from '@/lib/channels/sender';
import { igCommentSellingEnabled } from '@/lib/instagram/config';
import { likePrefix } from '../replay';
import { reachableFromEntry } from '../validate';
import type { FlowNodeRow, FlowRunRow, IgPrivateReplyNodeConfig } from '../types';
import { setRunVars } from './commerce';
import { RUN_INTENT_PREFIXES } from './failure';
import { type AdminClient, loadRunGraph, logEvent } from './run';

/** The run variable that remembers a skipped opener: `node`, and `resume` once the run went back to it. Keys only. A Connect flow step copies variables, so the run is named. */
export const OPENER_VAR = 'ig_opener_skipped';
/** `seq`: the transition at which the run went back. The same step at a later one (after a tap or the opener's timeout) does not go back again. */
interface SkippedOpener { run: string; node: string; resume?: string; seq?: number }

function skippedOpener(run: FlowRunRow): SkippedOpener | null {
  const value = run.vars?.[OPENER_VAR] as Partial<SkippedOpener> | null | undefined;
  return value && typeof value === 'object' && value.run === run.id && typeof value.node === 'string'
    ? { run: run.id, node: value.node, ...(typeof value.resume === 'string' ? { resume: value.resume, seq: value.seq } : {}) } : null;
}

const eventIdOf = (run: FlowRunRow): string | null =>
  (typeof run.vars?.ig_comment_event_id === 'string' && run.vars.ig_comment_event_id ? run.vars.ig_comment_event_id : null);

/**
 * Moves the run's own comment between "gets a private reply" and "answered in the open chat"; false when it is in another state, or its
 * private reply may have gone. The row is locked first, so the intent check sees what a worker sending the opener now has claimed
 * (private-reply.ts asks for the status again under that lock).
 */
export async function moveEvent(run: FlowRunRow, eventId: string, to: 'open_chat' | 'queued'): Promise<boolean> {
  const moved = await withTenant({ accountId: run.account_id, role: 'owner' }, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM instagram_comment_events WHERE account_id=${run.account_id}::uuid AND id=${eventId}::uuid FOR UPDATE`;
    return tx.$executeRaw`
    UPDATE instagram_comment_events e SET private_reply_status=${to}
    WHERE e.account_id=${run.account_id}::uuid AND e.id=${eventId}::uuid AND e.flow_run_id=${run.id}::uuid AND e.private_reply_status IN ('queued','open_chat')
      AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=e.account_id AND i.status<>'failed'
        AND i.idempotency_key=${run.account_id} || ':ig_private_reply:' || e.comment_id)`;
  }, getWorkerPrisma());
  return moved > 0;
}

/** At an ig_private_reply step: the step to go to instead of sending the opener, or null when the opener goes. Safe to run again after a crash. */
export async function skipOpener(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string | null> {
  const cfg = node.config as unknown as IgPrivateReplyNodeConfig;
  const eventId = eventIdOf(run);
  // A run that a message started always gets its opener.
  if (!eventId) return null;
  const skipped = skippedOpener(run);
  if (skipped?.node === node.node_key && skipped.resume) {
    await moveEvent(run, eventId, 'queued');
    return null;
  }
  const next = cfg.next_node_key;
  // Without a button the opener is the message itself: nothing would be left to send.
  if (!next || !cfg.opt_in_label?.trim() || !run.conversation_id) return null;
  if (skipped?.node !== node.node_key) {
    if (cfg.skip_when_open !== true || !igCommentSellingEnabled()) return null;
    const open = await withTenant({ accountId: run.account_id, role: 'owner' },
      (tx) => instagramAutomatedWindowOpen(tx, run.account_id, run.conversation_id!, new Date(), run.id), getWorkerPrisma());
    if (!open) return null;
    const { nodes } = await loadRunGraph(db, run);
    const after = reachableFromEntry(next, [...nodes.values()]);
    if ([...nodes.values()].some((n) => n.node_type === 'connect_flow' && after.has(n.node_key))) return null;
    await setRunVars(db, run, { [OPENER_VAR]: { run: run.id, node: node.node_key } satisfies SkippedOpener });
  }
  // The opener went out before (a job that crashed after the send): the run waits for its tap as ever.
  if (!(await moveEvent(run, eventId, 'open_chat'))) {
    await setRunVars(db, run, { [OPENER_VAR]: null });
    return null;
  }
  await logEvent(db, run.id, 'node_entered', node.node_key, { opener_skipped: true });
  return next;
}

/** The window closed at `node`, which sent nothing: the opener to go back to, or null when none was skipped or something may have gone out. */
export async function openerAfterSkip(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string | null> {
  const skipped = skippedOpener(run), seq = run.transition_seq ?? 0;
  // A message-started run has no comment to reply to, and a closed window lets nothing else through.
  if (!skipped || !eventIdOf(run) || (skipped.resume && (skipped.resume !== node.node_key || skipped.seq !== seq))) return null;
  const sent = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid AND status<>'failed' AND idempotency_key NOT LIKE '%:generation'
      AND idempotency_key LIKE ANY(${RUN_INTENT_PREFIXES.map((prefix) => likePrefix(`${run.account_id}:${prefix}:${run.id}:`))}::text[]) LIMIT 1`, getWorkerPrisma());
  if (sent.length || (await loadRunGraph(db, run)).nodes.get(skipped.node)?.node_type !== 'ig_private_reply') return null;
  if (!skipped.resume) {
    await setRunVars(db, run, { [OPENER_VAR]: { run: run.id, node: skipped.node, resume: node.node_key, seq } satisfies SkippedOpener });
    await logEvent(db, run.id, 'node_entered', node.node_key, { opener_instead: true });
  }
  return skipped.node;
}

/** Where the tap on an opener continues: at the step that could not send, when the opener was skipped first. */
export function afterOpener(run: FlowRunRow, node: FlowNodeRow, nodes: ReadonlyMap<string, FlowNodeRow>): string {
  const skipped = skippedOpener(run);
  return skipped?.node === node.node_key && skipped.resume && nodes.has(skipped.resume) ? skipped.resume
    : (node.config as unknown as IgPrivateReplyNodeConfig).next_node_key;
}
