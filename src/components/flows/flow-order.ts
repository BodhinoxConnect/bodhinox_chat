// A06 (135): the maths behind the "Which flow answers first" window. Pure.
//
// The workspace has one list of flow ids for all channels; only the order inside one kind of start counts. Flows without a
// place come after the others, oldest first. The window works on the whole list with every live flow in it, so moving one
// flow changes nobody else's turn, and saves it without the tail that would be the same anyway.
import { ORDER_KINDS, type OrderKind } from '@/lib/flows/flow-triggers';
import type { LiveFlow } from '@/lib/flows/settings';
import { reorderPositions } from '@/lib/sequences/schedule';

export type OrderChannel = Exclude<LiveFlow['channel'], 'any'>;
export const ORDER_CHANNELS: readonly OrderChannel[] = ['whatsapp', 'instagram', 'webchat'];

/** The stored order, then every live flow without a place. `live` is oldest first. */
export function wholeOrder(stored: readonly string[], live: readonly LiveFlow[]): string[] {
  const placed = new Set(stored);
  return [...stored, ...live.filter((flow) => !placed.has(flow.id)).map((flow) => flow.id)];
}

/** The list to save: without the flows at its end that stand oldest first already. Ids this screen does not know always stay. */
export function orderToSave(order: readonly string[], live: readonly LiveFlow[]): string[] {
  const age = new Map(live.map((flow, index) => [flow.id, index]));
  let end = order.length;
  for (let next = Infinity; end > 0; end--) {
    const own = age.get(order[end - 1]);
    if (own === undefined || own > next) break;
    next = own;
  }
  return order.slice(0, end);
}

/** A legacy flow on both channels counts on each; it never runs on the website chat. */
const runsOn = (flow: LiveFlow, channel: OrderChannel) => flow.channel === channel || (flow.channel === 'any' && channel !== 'webchat');

/** One channel's live flows by kind of start, both in the order they are asked. */
export function orderGroups(order: readonly string[], live: readonly LiveFlow[], channel: OrderChannel): { kind: OrderKind; flows: LiveFlow[] }[] {
  const place = new Map(order.map((id, index) => [id, index]));
  const flows = live.filter((flow) => runsOn(flow, channel)).sort((a, b) => place.get(a.id)! - place.get(b.id)!);
  return ORDER_KINDS.map((kind) => ({ kind, flows: flows.filter((flow) => flow.kinds.includes(kind)) })).filter((group) => group.flows.length > 0);
}

/** The whole order after one group was put in a new order: its flows share out the places they had, nobody else moves. */
export function placeGroup(order: readonly string[], group: readonly string[]): string[] {
  const members = new Set(group);
  const positions = reorderPositions(order.filter((id) => members.has(id)), group);
  if (!positions) return [...order];
  const inTurn = [...positions.keys()];
  let next = 0;
  return order.map((id) => (members.has(id) ? inTurn[next++] : id));
}
