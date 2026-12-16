import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuilderNode } from '@/components/flows/shared';
import { buildFlowGeneratorPrompt, normalizeGeneratedFlow } from '@/lib/ai/flow-generator';
import { parseDryRunRequest, simulateDryRun, type DryRunGraph } from './dry-run';
import { applyEdgeConnection, deriveCanvasEdges, outgoingSlots, unlinkNodeReferences } from './edges';
import { validateFlowForActivation, type FlowValidationContext } from './validate';

// v1.3-f outside the engine: canvas port, publish checks, dry run and the AI draft.
const node = (node_key: string, node_type: BuilderNode['node_type'], config: Record<string, unknown> = {}): BuilderNode => ({ node_key, node_type, config });
const start = node('start', 'start', { next_node_key: 'a' });
const end = node('done', 'end');
const on = () => vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
afterEach(() => vi.unstubAllEnvs());

describe('canvas', () => {
  const a = node('a', 'send_message', { text: 'Hi', next_node_key: 'done', failure_next: 'backup' });

  it('draws, connects and clears the Failed port, and only when the key is there', () => {
    expect(outgoingSlots(a)).toEqual([{ id: 'next', label: 'Next' }, { id: 'failed', label: 'Failed' }]);
    expect(outgoingSlots(node('a', 'send_message', { text: 'Hi', next_node_key: '' })).map((s) => s.id)).toEqual(['next']);
    expect(deriveCanvasEdges([a, node('backup', 'end'), end]).map((e) => [e.sourceHandle, e.target])).toContainEqual(['failed', 'backup']);
    expect(applyEdgeConnection(a, 'failed', 'done')).toEqual({ failure_next: 'done' });
    expect(unlinkNodeReferences([a], 'backup')[0].config).toMatchObject({ next_node_key: 'done', failure_next: '' });
  });

  it('leaves steps with their own Failed port alone', () => {
    expect(applyEdgeConnection(node('g', 'google_sheets', { failure_next: '' }), 'failed', 'x')).toEqual({ failure_next: 'x' });
    expect(outgoingSlots(node('p', 'payment_link', { failure_next: '' })).filter((s) => s.id === 'failed')).toHaveLength(1);
    expect(applyEdgeConnection(node('s', 'send_storefront_link'), 'failed', 'x')).toEqual({ failed_next: 'x' });
  });
});

describe('publish checks', () => {
  const issues = (nodes: BuilderNode[], context: FlowValidationContext = { sendFailurePath: true }) => validateFlowForActivation(
    { name: 'Flow', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start' }, [start, ...nodes, end], context);
  const errors = (nodes: BuilderNode[], context?: FlowValidationContext) => issues(nodes, context).filter((i) => i.severity === 'error');
  const send = (key: string, config: Record<string, unknown>) => node(key, 'send_message', { text: 'Hi', next_node_key: 'done', ...config });

  it('accepts a connected or an unconnected path', () => {
    expect(issues([send('a', { failure_next: 'b' }), send('b', {})])).toEqual([]);
    expect(issues([send('a', { failure_next: '' })])).toEqual([]);
  });

  it('refuses a missing target, and only warns while the switch is off', () => {
    expect(errors([send('a', { failure_next: 'gone' })])).toMatchObject([{ node_key: 'a', field: 'failure_next' }]);
    const off = issues([send('a', { failure_next: 'b' }), send('b', {})], {});
    expect(off).toMatchObject([{ severity: 'warning', node_key: 'a', field: 'failure_next' }]);
  });

  it('refuses a loop through the path, on itself, through a second send, and from a waiting step', () => {
    const loop = (nodes: BuilderNode[]) => errors(nodes).filter((i) => i.message.includes('a'));
    expect(loop([send('a', { failure_next: 'a' })])).toHaveLength(1);
    expect(loop([send('a', { failure_next: 'b' }), send('b', { next_node_key: 'a' })])).toHaveLength(1);
    const buttons = (failure: string) => node('a', 'send_buttons', { text: 'Pick', buttons: [{ reply_id: 'y', title: 'Yes', next_node_key: 'done' }], failure_next: failure });
    expect(loop([buttons('b'), send('b', { next_node_key: 'a' })])).toHaveLength(1);
    expect(errors([buttons('b'), send('b', {})])).toEqual([]);
  });

  it('knows last_error_code on the path', () => {
    const text = { text: 'Sorry ({{vars.last_error_code}})' };
    expect(issues([send('a', { failure_next: 'b' }), send('b', text)])).toEqual([]);
    expect(issues([send('a', { next_node_key: 'b' }), send('b', text)]).map((i) => i.severity)).toEqual(['warning']);
  });
});

describe('dry run', () => {
  const graph: DryRunGraph = {
    flow: { id: 'f', name: 'Flow', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start', fallback_policy: {}, channel_scope: 'whatsapp' },
    nodes: [start, node('a', 'send_message', { text: 'First', next_node_key: 'done', failure_next: 'b' }),
      node('b', 'send_message', { text: 'Backup', next_node_key: 'done' }), end], version: null,
  };
  const walk = (failNodes: string[], nodes = graph.nodes) => simulateDryRun({ ...graph, nodes }, { inputs: [], apiPorts: {}, failNodes },
    { workspace: { values: {}, secretKeys: new Set() }, contact: null, caps: {} }).trace.map((m) => m.text ?? m.note);

  it('parses fail_nodes strictly', () => {
    expect(parseDryRunRequest({ fail_nodes: ['a', 'b'] })?.failNodes).toEqual(['a', 'b']);
    for (const fail_nodes of ['a', [1], ['bad key'], { a: true }, Array.from({ length: 101 }, (_, i) => `n${i}`)]) expect(parseDryRunRequest({ fail_nodes })).toBeNull();
  });

  it('follows the path for a step marked as failing, only when it is connected and switched on', () => {
    expect(walk(['a'])).toEqual(['First', 'end']);
    on();
    expect(walk(['a'])).toEqual(['send_failed', 'Backup', 'end']);
    expect(walk([])).toEqual(['First', 'end']);
    expect(walk(['a', 'b'])).toEqual(['send_failed', 'Backup', 'end']);
  });
});

describe('AI drafts', () => {
  const ctx = { tags: [] };
  const draft = (failure_next: unknown) => normalizeGeneratedFlow({ name: 'F', trigger: { type: 'manual' }, entry: 'a', nodes: [
    { key: 'a', type: 'send_message', config: { text: 'Hi', next: 'q', failure_next } },
    { key: 'q', type: 'collect_input', config: { prompt_text: 'Name?', var_key: 'name', next: 'b', failure_next } },
    { key: 'b', type: 'send_buttons', config: { text: 'Pick', buttons: [{ title: 'Yes', next: 'l' }], failure_next } },
    { key: 'l', type: 'send_list', config: { text: 'Pick', button_label: 'Open', rows: [{ title: 'One', next: 'z' }], failure_next } },
    { key: 'z', type: 'end', config: {} },
  ] }, ctx);
  const paths = (failure_next: unknown) => draft(failure_next).value!.nodes.map((n) => n.config.failure_next).slice(1, 5);

  it('keeps failure_next on the four steps while it is on, and drops it while it is off', () => {
    expect(paths('z')).toEqual([undefined, undefined, undefined, undefined]);
    expect(buildFlowGeneratorPrompt(ctx)).not.toContain('failure_next');
    on();
    expect(paths('z')).toEqual(['z', 'z', 'z', 'z']);
    expect(paths('nowhere')).toEqual(['', '', '', '']);
    expect(paths(undefined)).toEqual([undefined, undefined, undefined, undefined]);
    expect(buildFlowGeneratorPrompt(ctx).match(/failure_next/g)).toHaveLength(4);
  });

  it('never fails a draft over an unusable value', () => { expect(draft(7).errors).toEqual([]); });

  it('drops paths that would make the draft a loop', () => {
    on();
    expect(draft('a').errors).toEqual([]);
    expect(paths('a')).toEqual(['', '', '', '']);
  });
});
