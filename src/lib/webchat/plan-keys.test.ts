import { describe, expect, it } from 'vitest';
import { FEATURES, LIMITS, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { withoutSwitchedPlanKeys } from './plan-keys';

const allFeatures = Object.fromEntries(FEATURES.map((f) => [f, true]));
const allLimits = Object.fromEntries(LIMITS.map((k) => [k, 5]));
const view = () => ({
  planId: 'pro', planName: 'Growth',
  features: { ...allFeatures }, limits: { ...allLimits }, usage: { ...allLimits },
  overridden: { features: ['instagram', 'web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'sms'], limits: ['seats', 'web_widgets'] },
});

describe('withoutSwitchedPlanKeys', () => {
  it('names exactly the website chat, shop branding, link page, SMS and Messenger keys', () => {
    expect(SWITCHED_PLAN_KEYS).toEqual({ features: ['web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'sms', 'messenger'], limits: ['web_widgets', 'messenger_pages'] });
    expect(FEATURES.slice(-7)).toEqual(SWITCHED_PLAN_KEYS.features);
    expect(LIMITS.slice(-2)).toEqual(SWITCHED_PLAN_KEYS.limits);
  });

  it('removes every switched key everywhere while every switch is off, leaving every other key as it was', () => {
    for (const env of [{}, { WEBCHAT_ENABLED: '1' }, { WEBCHAT_ENABLED: 'TRUE', SHOP_WHITE_LABEL_ENABLED: 'TRUE', LINK_PAGE_V2_ENABLED: 'TRUE' }]) {
      const out = withoutSwitchedPlanKeys(view(), env);
      expect(Object.keys(out.features)).toEqual(FEATURES.filter((f) => f !== 'sms' && f !== 'messenger' && !f.startsWith('web_chat') && f !== 'shop_unbranded' && !f.startsWith('link_page')));
      expect(Object.keys(out.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && k !== 'messenger_pages'));
      expect(Object.keys(out.usage)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && k !== 'messenger_pages'));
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
    expect(Object.keys(webchat.features)).toEqual(FEATURES.filter((f) => f !== 'sms' && f !== 'messenger' && f !== 'shop_unbranded' && !f.startsWith('link_page')));
    expect([Object.keys(webchat.limits), Object.keys(webchat.usage)]).toEqual([LIMITS.slice(0, -1), LIMITS.slice(0, -1)]);
    expect(webchat.overridden).toEqual({ features: ['instagram', 'web_chat', 'web_chat_unbranded'], limits: ['seats', 'web_widgets'] });
    const shop = withoutSwitchedPlanKeys(view(), { SHOP_WHITE_LABEL_ENABLED: 'true' });
    expect(Object.keys(shop.features)).toEqual(FEATURES.filter((f) => f !== 'sms' && f !== 'messenger' && !f.startsWith('web_chat') && !f.startsWith('link_page')));
    expect(Object.keys(shop.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && k !== 'messenger_pages'));
    expect(shop.overridden).toEqual({ features: ['instagram', 'shop_unbranded'], limits: ['seats'] });
    // v2.4-e1 and fix-h: link_page_plus and link_page are kept only while LINK_PAGE_V2_ENABLED is 'true'.
    const linkPage = withoutSwitchedPlanKeys(view(), { LINK_PAGE_V2_ENABLED: 'true' });
    expect(Object.keys(linkPage.features)).toEqual(FEATURES.filter((f) => f !== 'sms' && f !== 'messenger' && !f.startsWith('web_chat') && f !== 'shop_unbranded'));
    expect(linkPage.overridden).toEqual({ features: ['instagram', 'link_page_plus', 'link_page'], limits: ['seats'] });
  });

  it('v2.3-a: keeps sms only while SMS_ENABLED is on', () => {
    const sms = withoutSwitchedPlanKeys(view(), { SMS_ENABLED: 'true' });
    expect(Object.keys(sms.features)).toContain('sms');
    expect(sms.overridden).toEqual({ features: ['instagram', 'sms'], limits: ['seats'] });
  });

  it('v2.3-f: keeps the Messenger feature and Page limit only while MESSENGER_ENABLED is on', () => {
    const messenger = withoutSwitchedPlanKeys(view(), { MESSENGER_ENABLED: 'true' });
    expect(Object.keys(messenger.features)).toContain('messenger');
    expect(Object.keys(messenger.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets'));
  });

  it('returns the same object only while every switch is on', () => {
    const input = view();
    expect(withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', SMS_ENABLED: 'true', MESSENGER_ENABLED: 'true' })).toBe(input);
    const partial = withoutSwitchedPlanKeys(input, { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true' });
    expect(partial).not.toBe(input);
    expect(Object.keys(partial.features)).toEqual(FEATURES.filter((f) => f !== 'sms' && f !== 'messenger' && !f.startsWith('link_page')));
  });
});
