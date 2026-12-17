import { describe, expect, it } from 'vitest';
import { FEATURES, LIMITS, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { withoutSwitchedPlanKeys } from './plan-keys';

const allFeatures = Object.fromEntries(FEATURES.map((f) => [f, true]));
const allLimits = Object.fromEntries(LIMITS.map((k) => [k, 5]));
const view = () => ({
  planId: 'pro', planName: 'Growth',
  features: { ...allFeatures }, limits: { ...allLimits }, usage: { ...allLimits },
  overridden: { features: ['instagram', 'web_chat', 'web_chat_unbranded'], limits: ['seats', 'web_widgets'] },
});

describe('withoutSwitchedPlanKeys', () => {
  it('names exactly the website chat keys', () => {
    expect(SWITCHED_PLAN_KEYS).toEqual({ features: ['web_chat', 'web_chat_unbranded'], limits: ['web_widgets'] });
    expect(FEATURES.slice(-2)).toEqual(['web_chat', 'web_chat_unbranded']);
    expect(LIMITS.at(-1)).toBe('web_widgets');
  });

  it('removes web_chat and web_widgets everywhere while the switch is off, leaving every other key as it was', () => {
    for (const env of [{}, { WEBCHAT_ENABLED: '1' }, { WEBCHAT_ENABLED: 'TRUE' }]) {
      const out = withoutSwitchedPlanKeys(view(), env);
      expect(Object.keys(out.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat')));
      expect(Object.keys(out.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets'));
      expect(Object.keys(out.usage)).toEqual(LIMITS.filter((k) => k !== 'web_widgets'));
      expect(out.overridden).toEqual({ features: ['instagram'], limits: ['seats'] });
      expect(out).toMatchObject({ planId: 'pro', planName: 'Growth' });
    }
  });

  it('leaves a view without those parts alone', () => {
    const plain: { id: string; name: string; features?: Record<string, unknown> } = { id: 'basic', name: 'Starter' };
    expect(withoutSwitchedPlanKeys(plain, {})).toEqual({ id: 'basic', name: 'Starter' });
  });

  it('returns the same object while the switch is on', () => {
    const input = view();
    expect(withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true' })).toBe(input);
  });
});
