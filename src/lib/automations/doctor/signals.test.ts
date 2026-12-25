import { expect, it } from 'vitest';

import type { BuilderStepNode } from '../steps-tree';
import { HEALTH_SIGNALS, stepTypeAt } from './signals';
import en from '../../../../messages/en.json';

it('finds the step a rule issue points at', () => {
  const leaf = (step_type: string) => ({ step_type, step_config: {}, branches: { yes: [], no: [] } }) as unknown as BuilderStepNode;
  const tree = [leaf('wait'), { ...leaf('condition'), branches: { yes: [leaf('send_message')], no: [leaf('wait'), leaf('add_tag')] } }];
  expect(stepTypeAt('steps[0].hours', tree)).toBe('wait');
  expect(stepTypeAt('steps[1].field', tree)).toBe('condition');
  expect(stepTypeAt('steps[1].yes.steps[0].text', tree)).toBe('send_message');
  expect(stepTypeAt('steps[1].no.steps[1].tag', tree)).toBe('add_tag');
  expect(stepTypeAt('steps[9]', tree)).toBeNull();
  expect(stepTypeAt('steps', tree)).toBeNull();
  expect(stepTypeAt('trigger_config.keywords', tree)).toBeNull();
});

it('words every check on the page', () => {
  expect(HEALTH_SIGNALS.map((signal) => signal.name).sort()).toEqual(Object.keys(en.AutomationHealth.signals).sort());
});
