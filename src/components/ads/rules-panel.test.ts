// Duplicate opens the new rule form filled in from the rule being copied.
import { expect, it } from 'vitest';

import type { AdRuleDto } from '@/lib/meta-ads/rules';
import { ruleDraft } from './rules-panel';

const rule: AdRuleDto = {
  id: '1', name: 'Stop expensive ads', level: 'ad', metric: 'cpm', operator: 'lt', threshold: 12.5, windowDays: 7, minSpend: 500,
  action: 'pause', enabled: true, lastRunAt: null, createdAt: '2026-12-01T00:00:00Z',
};

it('fills the form from the copied rule, under the name it is given', () => {
  expect(ruleDraft(rule, true, 'Stop expensive ads (copy)')).toEqual({
    name: 'Stop expensive ads (copy)', action: 'pause', level: 'ad', metric: 'cpm', operator: 'lt', threshold: '12.5', windowDays: 7, minSpend: '500',
  });
  expect(ruleDraft({ ...rule, minSpend: 0 }, true, 'x'.repeat(130))).toMatchObject({ minSpend: '', name: 'x'.repeat(120) });
});

it('copies a pausing rule as an alert while pausing is not turned on', () => {
  expect(ruleDraft(rule, false, 'Copy').action).toBe('notify');
});

it('starts empty without a rule to copy', () => {
  expect(ruleDraft(null, true)).toMatchObject({ name: '', action: 'pause', level: 'adset', metric: 'cost_per_result', threshold: '', windowDays: 3, minSpend: '' });
});
