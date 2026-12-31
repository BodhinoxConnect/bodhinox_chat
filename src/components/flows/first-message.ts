import { defaultConfigFor, uniqueNodeKey, type BuilderState } from './flow-editor-state';
import type { BuilderNode } from './shared';

/** The flow with `text` as its first message: behind a start step, else in front of the first step. */
export function withFirstMessage(state: BuilderState, text: string): BuilderState {
  const entry = state.nodes.find((n) => n.node_key === state.entry_node_id);
  const key = uniqueNodeKey('automated_assistant', state.nodes);
  const start = entry?.node_type === 'start' ? entry : null;
  const next = start ? start.config.next_node_key : entry?.node_key;
  const beside = state.nodes.find((n) => n.node_key === next);
  const message: BuilderNode = { node_key: key, node_type: 'send_message',
    config: { ...defaultConfigFor('send_message'), text, next_node_key: typeof next === 'string' ? next : '' },
    // On the canvas: just above the step it leads to.
    ...(typeof beside?.position_x === 'number' && typeof beside.position_y === 'number' ? { position_x: beside.position_x, position_y: beside.position_y - 240 } : {}) };
  if (!start) return { ...state, nodes: [message, ...state.nodes], entry_node_id: key };
  return { ...state, nodes: [...state.nodes.map((n) => (n === start ? { ...n, config: { ...n.config, next_node_key: key } } : n)), message] };
}
