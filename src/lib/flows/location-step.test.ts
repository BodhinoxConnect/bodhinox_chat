import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfigFor } from '@/components/flows/flow-editor-state';
import type { BuilderNode } from '@/components/flows/shared';
import { flowEntryLimitEnabled, flowExtraStepsEnabled, flowStepGatedOff } from './extra-steps-flag';
import { locationFromStep } from './location-step';
import { startPreview } from './preview';
import { channelScopeIssues, validateFlowForActivation } from './validate';

// A05: the map pin step (send_location) in the validator, the preview and its switch. The engine and the
// real send are in location-step.integration.test.ts.
const shop = { latitude: 12.9716, longitude: '77.5946', name: 'Main shop', address: '1 MG Road', next_node_key: 'done' };
const flow = { name: 'Pin', trigger_type: 'manual' as const, trigger_config: {}, entry_node_id: 'start' };
const nodes = (config: Record<string, unknown>) => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pin' } },
  { node_key: 'pin', node_type: 'send_location', config },
  { node_key: 'done', node_type: 'handoff', config: {} },
];
const fields = (config: Record<string, unknown>, extraSteps?: boolean) =>
  validateFlowForActivation(flow, nodes(config), { extraSteps }).filter((i) => i.severity === 'error').map((i) => i.field);

afterEach(() => vi.unstubAllEnvs());

describe('locationFromStep', () => {
  it('reads numbers and typed numbers, and fills only the name and address', () => {
    const fill = vi.fn((text: string) => text.replace('{{vars.x}}', 'filled'));
    expect(locationFromStep({ ...shop, name: 'Shop {{vars.x}}' }, fill)).toEqual({ latitude: 12.9716, longitude: 77.5946, name: 'Shop filled', address: '1 MG Road' });
    expect(fill).toHaveBeenCalledTimes(2);
    expect(locationFromStep({ latitude: 0, longitude: 0 })).toEqual({ latitude: 0, longitude: 0, name: null, address: null });
  });

  it('never takes an empty, missing, placeholder or out-of-range number as a place', () => {
    for (const bad of ['', '  ', undefined, null, '{{vars.lat}}', 'abc', 90.1, -91, NaN, Infinity, true])
      expect(locationFromStep({ ...shop, latitude: bad }), String(bad)).toBeNull();
    for (const bad of ['', undefined, 180.5, '-181']) expect(locationFromStep({ ...shop, longitude: bad }), String(bad)).toBeNull();
  });

  it('cuts a filled text to what Meta takes instead of failing the step', () => {
    const place = locationFromStep({ ...shop, name: 'n', address: 'a' }, (text) => (text === 'n' ? `${'x'.repeat(99)}\u{1F600}` : 'y'.repeat(900)));
    expect(place?.name).toBe('x'.repeat(99));
    expect(place?.address).toHaveLength(300);
  });
});

describe('publishing a map pin', () => {
  it('accepts a complete step, and one that ends the flow', () => {
    expect(fields(shop, true)).toEqual([]);
    expect(fields({ ...shop, next_node_key: '' }, true)).toEqual([]);
  });

  it('refuses a new step with no place, long texts and a missing next step', () => {
    expect(fields(defaultConfigFor('send_location'), true)).toEqual(['latitude']);
    expect(fields({ ...shop, longitude: 181 })).toEqual(['latitude']);
    expect(fields({ ...shop, name: 'n'.repeat(101), address: 'a'.repeat(301), next_node_key: 'gone' })).toEqual(['name', 'address', 'next_node_key']);
  });

  it('is refused while the switch is off, and only where the server says so', () => {
    expect(fields(shop, false)).toEqual(['node_type']);
    expect(fields(shop)).toEqual([]);
  });

  it('is WhatsApp only: Instagram and website chat refuse it, so a copied flow shows it as a problem', () => {
    const problems = (channel: 'whatsapp' | 'instagram' | 'webchat') => channelScopeIssues(channel, 'keyword', nodes(shop))
      .filter((i) => i.severity === 'error' && i.node_key === 'pin').map((i) => i.field);
    expect(problems('whatsapp')).toEqual([]);
    expect(problems('instagram')).toEqual(['node_type']);
    expect(problems('webchat')).toEqual(['node_type']);
  });

  it('counts as a step that moves on by itself, so a loop of pins is refused', () => {
    const loop = validateFlowForActivation(flow, nodes({ ...shop, next_node_key: 'pin' }), { extraSteps: true });
    expect(loop.some((i) => i.severity === 'error')).toBe(true);
  });
});

it('the preview shows the place and goes on', () => {
  const run = startPreview(nodes({ ...shop, next_node_key: '' }) as BuilderNode[], 'start');
  expect(run.messages.find((m) => m.nodeKey === 'pin')).toMatchObject({ from: 'bot', text: 'Main shop\n1 MG Road',
    place: { latitude: 12.9716, longitude: 77.5946, name: 'Main shop', address: '1 MG Road' } });
  const plain = startPreview(nodes({ latitude: 1.5, longitude: 2, next_node_key: '' }) as BuilderNode[], 'start');
  expect(plain.messages.find((m) => m.nodeKey === 'pin')?.text).toBe('1.5, 2');
});

it('both switches are off unless exactly true; a contact card is refused either way until it is built', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'false']) {
    expect(flowExtraStepsEnabled({ FLOW_EXTRA_STEPS_ENABLED: value })).toBe(false);
    expect(flowEntryLimitEnabled({ FLOW_ENTRY_LIMIT_ENABLED: value })).toBe(false);
  }
  const on = { FLOW_EXTRA_STEPS_ENABLED: 'true' };
  expect(flowExtraStepsEnabled(on)).toBe(true);
  expect(flowEntryLimitEnabled({ FLOW_ENTRY_LIMIT_ENABLED: 'true' })).toBe(true);
  expect(['', 'true'].map((on) => flowStepGatedOff('send_sms', { SMS_ENABLED: 'true', SMS_CAMPAIGNS_ENABLED: on }))).toEqual([true, false]);
  expect(['send_location', 'send_contact', 'send_media'].map((type) => [flowStepGatedOff(type, {}), flowStepGatedOff(type, on)]))
    .toEqual([[true, false], [true, true], [false, false]]);
});
