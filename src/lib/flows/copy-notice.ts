// What to tell someone after "Copy to the other channel" (P3 row 3's
// POST /api/flows/[id]/duplicate answers { flow, issues, dropped_triggers }):
// the triggers the copy left out, and how many publish-blocking problems it
// still has. Pure and client-safe.
import type { FlowTriggerType } from './types';

export interface ChannelCopyNotice {
  /** Source triggers the other channel does not offer, in source order, without repeats. */
  dropped: FlowTriggerType[];
  /** Distinct errors that stop the copy going live (each step counted once). */
  blocking: number;
  /** A product step was copied to Instagram: its product is chosen again and its texts are not sent (backlog 304). */
  product?: true;
}

interface IssueLike {
  severity?: unknown;
  node_key?: unknown;
  scope?: unknown;
  field?: unknown;
  message?: unknown;
}

export function channelCopyNotice(issues: unknown, dropped: unknown): ChannelCopyNotice {
  const droppedList = Array.isArray(dropped)
    ? [...new Set(dropped.filter((d): d is FlowTriggerType => typeof d === 'string'))]
    : [];
  const errors = new Set<string>();
  if (Array.isArray(issues)) {
    for (const raw of issues as IssueLike[]) {
      if (!raw || typeof raw !== 'object' || raw.severity !== 'error') continue;
      errors.add(typeof raw.node_key === 'string' ? `node:${raw.node_key}` : `${String(raw.scope)}:${String(raw.field)}:${String(raw.message)}`);
    }
  }
  const product = Array.isArray(issues) && (issues as IssueLike[]).some((i) => i?.severity === 'warning' && i.field === 'product_retailer_id');
  return { dropped: droppedList, blocking: errors.size, ...(product ? { product: true as const } : {}) };
}
