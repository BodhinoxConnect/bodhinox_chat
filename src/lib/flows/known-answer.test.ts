import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuilderNode } from '@/components/flows/shared';
import { subjectKeys } from '@/components/flows/forms/condition-subjects';
import { copyIssues } from './copy-to-channel';
import { parseDryRunRequest, simulateDryRun, type DryRunContact, type DryRunGraph } from './dry-run';
import type { FlowChannelScope } from './types';
import { validateFlowForActivation } from './validate';
import { definitionHash } from './versions';

// A05: "Skip if we already know the answer" (126) and "returning customer" (120) in the validator, the dry run and the
// version hash. The engine and the database are in known-answer.integration.test.ts.
const CITY = '5b1c0f3e-0000-4000-8000-000000000001';
const known = { prompt_text: 'City?', var_key: 'city', save_to: { target: 'custom_field', key: CITY }, skip_if_known: true, next_node_key: 'thanks' };
const back = { subject: 'system', subject_key: 'returning', operator: 'equals', value: 'true' };
const nodes = (question: Record<string, unknown> = known, condition: Record<string, unknown> = { rules: [back] }) => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'who' } },
  { node_key: 'who', node_type: 'condition', config: { ...condition, true_next: 'ask', false_next: 'ask' } },
  { node_key: 'ask', node_type: 'collect_input', config: question },
  { node_key: 'thanks', node_type: 'send_message', config: { text: 'So {{vars.city}}', next_node_key: '' } },
] as BuilderNode[];
const flow = (channel_scope: FlowChannelScope = 'whatsapp') => ({ id: CITY, name: 'Known', trigger_type: 'manual' as const, trigger_config: {}, entry_node_id: 'start',
  fallback_policy: {}, channel_scope });
const errors = (list: BuilderNode[], extraSteps?: boolean, scope?: FlowChannelScope) =>
  validateFlowForActivation(flow(scope), list, { extraSteps }).filter((i) => i.severity === 'error').map((i) => [i.node_key, i.field]);

afterEach(() => vi.unstubAllEnvs());

describe('publishing', () => {
  it('accepts both on WhatsApp and Instagram', () => {
    expect(errors(nodes(), true)).toEqual([]);
    expect(errors(nodes(), true, 'instagram')).toEqual([]);
    expect(errors(nodes())).toEqual([]);
  });

  it('refuses both while the switch is off, in a grouped and in an old single rule', () => {
    expect(errors(nodes(), false)).toEqual([['who', 'rules.0.subject_key'], ['ask', 'skip_if_known']]);
    expect(errors(nodes({ ...known, skip_if_known: false }, back), false)).toEqual([['who', 'subject_key']]);
  });

  it('needs "save answer to" for the skip', () => {
    expect(errors(nodes({ ...known, save_to: undefined }), true)).toEqual([['ask', 'skip_if_known']]);
    expect(errors(nodes({ ...known, save_to: undefined, skip_if_known: false }), true)).toEqual([]);
  });

  it('refuses both on website chat', () => {
    const found = errors(nodes(), true, 'webchat');
    expect(found).toContainEqual(['ask', 'skip_if_known']);
    expect(found).toContainEqual(['who', 'rules.0.subject_key']);
  });

  it('a copy to the other channel has nothing to solve', () => {
    for (const channel of ['whatsapp', 'instagram'] as const)
      expect(copyIssues(channel, { trigger_type: 'manual', extra_triggers: [], dropped: [] }, nodes())).toEqual([]);
  });

  it('a flow without the new settings has the same hash as before, and the setting is a change', () => {
    const old = { ...known, skip_if_known: undefined };
    const def = (question: Record<string, unknown>) => ({ ...flow(), nodes: nodes(question, { subject: 'var', subject_key: 'x', operator: 'present' }) });
    expect(definitionHash(def(old))).toBe('9c5869d11828a1658de1ddaaeb5dd6b89da06c55c32dfcfc70e5ef05479d8704');
    expect(definitionHash(def(known))).not.toBe(definitionHash(def(old)));
  });

  it('the builder offers the new fact only with the switch', () => {
    const before = ['ig_username', 'last_interaction_at', 'window_open_until', 'subscribed', 'contact_id'];
    expect(subjectKeys('system')).toEqual(before);
    expect(subjectKeys('system', true)).toEqual([...before, 'returning']);
  });
});

describe('dry run', () => {
  const contact = (over: Partial<DryRunContact> = {}): DryRunContact => ({ id: CITY, name: 'Asha', phone: '+91******3210', email: null, company: null, masked: true,
    tagIds: new Set(), fields: new Map([[CITY, 'Pune']]), ...over });
  const run = (list: BuilderNode[], o: { contact?: DryRunContact | null; returning?: boolean; inputs?: Array<{ option_id?: string; text?: string }>; scope?: FlowChannelScope } = {}) => {
    const graph: DryRunGraph = { flow: flow(o.scope), nodes: list, version: null };
    return simulateDryRun(graph, { inputs: o.inputs ?? [], apiPorts: {}, returning: o.returning },
      { workspace: { values: {}, secretKeys: new Set() }, contact: o.contact === undefined ? contact() : o.contact, caps: {}, now: new Date('2026-12-08T04:30:00Z') });
  };
  const on = () => vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', 'true');
  const shown = (r: ReturnType<typeof run>) => r.trace.filter((m) => m.nodeKey !== 'start').map((m) => m.note ?? m.text);

  it('reads the tester\'s choice strictly', () => {
    expect(parseDryRunRequest({ returning: true })?.returning).toBe(true);
    expect(parseDryRunRequest({ returning: false })?.returning).toBe(false);
    expect(parseDryRunRequest({})).not.toHaveProperty('returning');
    expect(parseDryRunRequest({ returning: 'yes' })).toBeNull();
  });

  it('takes the branch the tester chose, and waits for the tester without a choice', () => {
    on();
    const list = nodes(known);
    list[1].config = { rules: [back], true_next: 'thanks', false_next: '' };
    expect(run(list, { returning: true }).trace.find((m) => m.note === 'condition_result')?.detail).toBe('true');
    expect(run(list, { returning: false }).trace.find((m) => m.note === 'condition_result')?.detail).toBe('false');
    expect(run(list).waiting).toMatchObject({ kind: 'branch', node_key: 'who' });
  });

  it('shows a skipped question and uses the stored answer', () => {
    on();
    const result = run(nodes(), { returning: true });
    expect(shown(result)).toEqual(expect.arrayContaining(['known_answer', 'So Pune']));
    expect(shown(result)).not.toContain('City?');
    expect(result.ended).toBe(true);
  });

  it('asks when the switch is off, nobody is chosen, nothing or something invalid is stored, or on website chat', () => {
    expect(run(nodes(), { returning: true }).waiting?.node_key).toBe('ask');
    on();
    expect(run(nodes(), { returning: true, contact: null }).waiting?.node_key).toBe('ask');
    expect(run(nodes(), { returning: true, contact: contact({ fields: new Map() }) }).waiting?.node_key).toBe('ask');
    expect(run(nodes({ ...known, validation: 'email' }), { returning: true }).waiting?.node_key).toBe('ask');
    expect(run(nodes(), { returning: true, scope: 'webchat' }).waiting?.node_key).toBe('ask');
    expect(run(nodes({ ...known, skip_if_known: undefined }), { returning: true }).waiting?.node_key).toBe('ask');
  });

  it('asks at the second visit, also after the tester answered something in between', () => {
    on();
    const list = [...nodes({ ...known, next_node_key: 'right' }), { node_key: 'right', node_type: 'collect_input',
      config: { prompt_text: 'Right?', var_key: 'right', next_node_key: 'ask' } } as BuilderNode];
    const result = run(list, { returning: true, inputs: [{ text: 'no' }] });
    expect(shown(result).slice(-4)).toEqual(['known_answer', 'Right?', 'no', 'City?']);
    expect(result.waiting?.node_key).toBe('ask');
  });

  it('fills the friendly date, and takes a masked number as known', () => {
    on();
    const date = { ...known, validation: 'date', date_window: 'future', next_node_key: 'thanks' };
    const list = nodes(date);
    list[3].config = { text: '{{vars.city}} {{vars.city_text}}', next_node_key: '' };
    expect(shown(run(list, { returning: true, contact: contact({ fields: new Map([[CITY, '24/12/2026']]) }) }))).toContain('2026-12-24 Thu, 24 Dec');
    expect(run(list, { returning: true, contact: contact({ fields: new Map([[CITY, '2026-12-01']]) }) }).waiting?.node_key).toBe('ask');
    const phone = nodes({ ...known, validation: 'phone', save_to: { target: 'contact_field', key: 'phone' } });
    expect(shown(run(phone, { returning: true }))).toContain('So +91******3210');
  });
});
