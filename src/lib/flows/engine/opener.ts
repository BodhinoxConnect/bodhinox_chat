// Backlog 254 (IG_COMMENT_SELLING_ENABLED): "Skip the opening message when a chat is already open". An ig_private_reply step
// with skip_when_open goes straight to its next step while the person's 24-hour window is open. The comment's event then needs
// no private reply ('no_rule'), so nothing else answers it. When the window closes before anything went out, the run goes back
// to the opener: the event is 'queued' again and gets its one private reply, and the tap continues at the step that could not
// send, so no step before it runs twice. Once a message of the run went out, or may have, there is no way back.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { instagramAutomatedWindowOpen } from '@/lib/channels/sender';
import { igCommentSellingEnabled } from '@/lib/instagram/config';
import { likePrefix } from '../replay';
import type { FlowNodeRow, FlowRunRow, IgPrivateReplyNodeConfig } from '../types';
import { setRunVars } from './commerce';
import { RUN_INTENT_PREFIXES } from './failure';
import { type AdminClient, logEvent } from './run';

/** The run variable that remembers a skipped opener: `node`, and `resume` once the run went back to it. Keys only. */
export const OPENER_VAR = 'ig_opener_skipped';
interface SkippedOpener { node: string; resume?: string }

function skippedOpener(run: FlowRunRow): SkippedOpener | null {
  const value = run.vars?.[OPENER_VAR] as Partial<SkippedOpener> | null | undefined;
  return value && typeof value === 'object' && typeof value.node === 'string'
    ? { node: value.node, ...(typeof value.resume === 'string' ? { resume: value.resume } : {}) } : null;
}

const eventIdOf = (run: FlowRunRow): string | null =>
  (typeof run.vars?.ig_comment_event_id === 'string' && run.vars.ig_comment_event_id ? run.vars.ig_comment_event_id : null);

/** Moves the run's own comment between "gets a private reply" and "needs none"; false when it is in another state, or its private reply may have gone. */
async function moveEvent(run: FlowRunRow, eventId: string, to: 'no_rule' | 'queued'): Promise<boolean> {
  const moved = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE instagram_comment_events e SET private_reply_status=${to}
    WHERE e.account_id=${run.account_id}::uuid AND e.id=${eventId}::uuid AND e.flow_run_id=${run.id}::uuid AND e.private_reply_status IN ('queued','no_rule')
      AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=e.account_id AND i.status<>'failed'
        AND i.idempotency_key=${run.account_id} || ':ig_private_reply:' || e.comment_id)`, getWorkerPrisma());
  return moved > 0;
}

/** At an ig_private_reply step: the step to go to instead of sending the opener, or null when the opener goes. Safe to run again after a crash. */
export async function skipOpener(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string | null> {
  const cfg = node.config as unknown as IgPrivateReplyNodeConfig;
  const eventId = eventIdOf(run);
  const skipped = skippedOpener(run);
  if (skipped?.node === node.node_key && skipped.resume) {
    if (eventId) await moveEvent(run, eventId, 'queued');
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
    await setRunVars(db, run, { [OPENER_VAR]: { node: node.node_key } satisfies SkippedOpener });
  }
  // The opener went out before (a job that crashed after the send): the run waits for its tap as ever.
  if (eventId && !(await moveEvent(run, eventId, 'no_rule'))) {
    await setRunVars(db, run, { [OPENER_VAR]: null });
    return null;
  }
  await logEvent(db, run.id, 'node_entered', node.node_key, { opener_skipped: true });
  return next;
}

/** The window closed at `node`, which sent nothing: the opener to go back to, or null when none was skipped or something may have gone out. */
export async function openerAfterSkip(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string | null> {
  const skipped = skippedOpener(run);
  // A message-started run has no comment to reply to, and a closed window lets nothing else through.
  if (!skipped || !eventIdOf(run) || (skipped.resume && skipped.resume !== node.node_key)) return null;
  const sent = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid AND status<>'failed'
      AND idempotency_key LIKE ANY(${RUN_INTENT_PREFIXES.map((prefix) => likePrefix(`${run.account_id}:${prefix}:${run.id}:`))}::text[]) LIMIT 1`, getWorkerPrisma());
  if (sent.length) return null;
  if (!skipped.resume) {
    await setRunVars(db, run, { [OPENER_VAR]: { node: skipped.node, resume: node.node_key } satisfies SkippedOpener });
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
