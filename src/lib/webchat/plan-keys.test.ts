import { describe, expect, it } from 'vitest';
import { FEATURES, LIMITS, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { withoutSwitchedPlanKeys } from './plan-keys';

const allFeatures = Object.fromEntries(FEATURES.map((f) => [f, true]));
const allLimits = Object.fromEntries(LIMITS.map((k) => [k, 5]));
const view = () => ({
  planId: 'pro', planName: 'Growth',
  features: { ...allFeatures }, limits: { ...allLimits }, usage: { ...allLimits },
  overridden: { features: ['instagram', 'web_chat', 'web_chat_unbranded', 'shop_unbranded'], limits: ['seats', 'web_widgets'] },
});

describe('withoutSwitchedPlanKeys', () => {
  it('names exactly the website chat and shop branding keys', () => {
    expect(SWITCHED_PLAN_KEYS).toEqual({ features: ['web_chat', 'web_chat_unbranded', 'shop_unbranded'], limits: ['web_widgets'] });
    expect(FEATURES.slice(-3)).toEqual(['web_chat', 'web_chat_unbranded', 'shop_unbranded']);
    expect(LIMITS.at(-1)).toBe('web_widgets');
  });

  it('removes every switched key everywhere while both switches are off, leaving every other key as it was', () => {
    for (const env of [{}, { WEBCHAT_ENABLED: '1' }, { WEBCHAT_ENABLED: 'TRUE', SHOP_WHITE_LABEL_ENABLED: 'TRUE' }]) {
      const out = withoutSwitchedPlanKeys(view(), env);
      expect(Object.keys(out.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && f !== 'shop_unbranded'));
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

  it('hides each key by its own switch', () => {
    const webchat = withoutSwitchedPlanKeys(view(), { WEBCHAT_ENABLED: 'true' });
    expect(Object.keys(webchat.features)).toEqual(FEATURES.filter((f) => f !== 'shop_unbranded'));
    expect([Object.keys(webchat.limits), Object.keys(webchat.usage)]).toEqual([[...LIMITS], [...LIMITS]]);
    expect(webchat.overridden).toEqual({ features: ['instagram', 'web_chat', 'web_chat_unbranded'], limits: ['seats', 'web_widgets'] });
    const shop = withoutSwitchedPlanKeys(view(), { SHOP_WHITE_LABEL_ENABLED: 'true' });
    expect(Object.keys(shop.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat')));
    expect(Object.keys(shop.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets'));
    expect(shop.overridden).toEqual({ features: ['instagram', 'shop_unbranded'], limits: ['seats'] });
  });

  it('returns the same object while both switches are on', () => {
    const input = view();
    expect(withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true' })).toBe(input);
  });
});
