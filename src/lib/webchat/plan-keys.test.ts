import { describe, expect, it } from 'vitest';
import { FEATURES, LIMITS, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { withoutSwitchedPlanKeys } from './plan-keys';

const allFeatures = Object.fromEntries(FEATURES.map((f) => [f, true]));
const allLimits = Object.fromEntries(LIMITS.map((k) => [k, 5]));
const view = () => ({
  planId: 'pro', planName: 'Growth',
  features: { ...allFeatures }, limits: { ...allLimits }, usage: { ...allLimits },
  overridden: { features: ['instagram', 'web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'voice_agent'],
    limits: ['seats', 'web_widgets', 'voice_lines', 'voice_minutes_included'] },
});

describe('withoutSwitchedPlanKeys', () => {
  it('names exactly the website chat, shop branding, link page and AI calling keys', () => {
    expect(SWITCHED_PLAN_KEYS).toEqual({ features: ['web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'voice_agent'],
      limits: ['web_widgets', 'voice_lines', 'voice_minutes_included'] });
    expect(FEATURES.slice(-6)).toEqual(['web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'voice_agent']);
    expect(LIMITS.slice(-3)).toEqual(['web_widgets', 'voice_lines', 'voice_minutes_included']);
  });

  it('removes every switched key everywhere while every switch is off, leaving every other key as it was', () => {
    for (const env of [{}, { WEBCHAT_ENABLED: '1' }, { WEBCHAT_ENABLED: 'TRUE', SHOP_WHITE_LABEL_ENABLED: 'TRUE', LINK_PAGE_V2_ENABLED: 'TRUE', VOICE_AGENT_ENABLED: 'TRUE' }]) {
      const out = withoutSwitchedPlanKeys(view(), env);
      expect(Object.keys(out.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && f !== 'shop_unbranded' && !f.startsWith('link_page') && f !== 'voice_agent'));
      expect(Object.keys(out.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
      expect(Object.keys(out.usage)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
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
    expect(Object.keys(webchat.features)).toEqual(FEATURES.filter((f) => f !== 'shop_unbranded' && !f.startsWith('link_page') && f !== 'voice_agent'));
    // Website chat on, AI calling off: both voice limits stay hidden.
    const noVoice = LIMITS.filter((k) => !k.startsWith('voice_'));
    expect([Object.keys(webchat.limits), Object.keys(webchat.usage)]).toEqual([noVoice, noVoice]);
    expect(webchat.overridden).toEqual({ features: ['instagram', 'web_chat', 'web_chat_unbranded'], limits: ['seats', 'web_widgets'] });
    const shop = withoutSwitchedPlanKeys(view(), { SHOP_WHITE_LABEL_ENABLED: 'true' });
    expect(Object.keys(shop.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && !f.startsWith('link_page') && f !== 'voice_agent'));
    expect(Object.keys(shop.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
    expect(shop.overridden).toEqual({ features: ['instagram', 'shop_unbranded'], limits: ['seats'] });
    // v2.4-e1 and fix-h: link_page_plus and link_page are kept only while LINK_PAGE_V2_ENABLED is 'true'.
    const linkPage = withoutSwitchedPlanKeys(view(), { LINK_PAGE_V2_ENABLED: 'true' });
    expect(Object.keys(linkPage.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && f !== 'shop_unbranded' && f !== 'voice_agent'));
    expect(linkPage.overridden).toEqual({ features: ['instagram', 'link_page_plus', 'link_page'], limits: ['seats'] });
    const voice = withoutSwitchedPlanKeys(view(), { VOICE_AGENT_ENABLED: 'true' });
    expect(Object.keys(voice.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && f !== 'shop_unbranded' && !f.startsWith('link_page')));
    expect(Object.keys(voice.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets'));
    expect(voice.overridden).toEqual({ features: ['instagram', 'voice_agent'], limits: ['seats', 'voice_lines', 'voice_minutes_included'] });
  });

  it('never shows the voice limits, which would read as unlimited, without the voice_agent feature', () => {
    const every = { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true' };
    const without = { ...view(), features: { ...allFeatures, voice_agent: false }, limits: { ...allLimits, voice_lines: null, voice_minutes_included: null } };
    const out = withoutSwitchedPlanKeys(without, every);
    expect(out.features).toEqual(without.features); // the feature itself shows as not included
    const noVoice = LIMITS.filter((k) => !k.startsWith('voice_'));
    expect([Object.keys(out.limits), Object.keys(out.usage)]).toEqual([noVoice, noVoice]);
    expect(out.overridden.limits).toEqual(['seats', 'web_widgets']);
  });

  it('never shows included minutes without a number, which count as none but would read as unlimited', () => {
    const out = withoutSwitchedPlanKeys({ ...view(), limits: { ...allLimits, voice_lines: null, voice_minutes_included: null } }, { VOICE_AGENT_ENABLED: 'true' });
    expect(out.limits).toHaveProperty('voice_lines', null);
    for (const part of [out.limits, out.usage]) expect(part).not.toHaveProperty('voice_minutes_included');
    expect(out.overridden.limits).toEqual(['seats', 'voice_lines']);
  });

  it('returns the same object only while every switch is on', () => {
    const input = view();
    expect(withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true' })).toBe(input);
    const partial = withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true' });
    expect(partial).not.toBe(input);
    expect(Object.keys(partial.features)).toEqual(FEATURES.filter((f) => !f.startsWith('link_page')));
  });
});
