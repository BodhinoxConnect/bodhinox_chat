import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConditions, parseRoutingRuleInput, readRule, RoutingRuleError, ruleMatches } from './routing';

// Phase 11: routing rules can match a conversation's channel.
const NUMBER = '5f0c1a0e-7d1e-4c55-9a43-3b0f2a6c1d11';
const base = { tagIds: new Set<string>(), text: 'hello', whatsappConfigId: NUMBER, withinWorkingHours: true };

describe('routing channel condition', () => {
  it('parses whatsapp and instagram, rejects anything else', () => {
    expect(parseConditions({ channel: 'instagram' })).toEqual({ channel: 'instagram' });
    expect(parseConditions({ channel: 'whatsapp' })).toEqual({ channel: 'whatsapp' });
    expect(parseConditions({ channel: null })).toEqual({});
    expect(parseConditions({ channel: 'sms' })).toBeNull();
    // v2.3-f: only for a caller that allows it, as routing rules do and inbox rules do not.
    expect(parseConditions({ channel: 'messenger' }, true, true)).toBeNull();
    expect(parseConditions({ channel: 'messenger' }, false, false, true)).toEqual({ channel: 'messenger' });
    expect(parseConditions({ channel: ['instagram'] })).toBeNull();
  });

  it('matches only the conversation channel; an unknown channel matches no channel rule', () => {
    expect(ruleMatches({ channel: 'instagram' }, { ...base, whatsappConfigId: null, channel: 'instagram' })).toBe(true);
    expect(ruleMatches({ channel: 'instagram' }, base)).toBe(false);
    expect(ruleMatches({ channel: 'whatsapp' }, base)).toBe(false);
    expect(ruleMatches({ channel: 'whatsapp' }, { ...base, channel: 'whatsapp' })).toBe(true);
    expect(ruleMatches({ channel: 'whatsapp' }, { ...base, whatsappConfigId: null, channel: 'instagram' })).toBe(false);
    // A rule without a channel condition matches both, as before.
    expect(ruleMatches({}, { ...base, whatsappConfigId: null, channel: 'instagram' })).toBe(true);
  });

  it('never matches a number rule on an Instagram conversation', () => {
    expect(ruleMatches({ whatsapp_config_id: NUMBER }, { ...base, whatsappConfigId: null, channel: 'instagram' })).toBe(false);
  });
});

describe('routing webchat channel condition (v1.2-w2)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { name: 'Web', conditions: { channel: 'webchat' }, assign_to: { mode: 'member', user_id: NUMBER } };
  it('a create/update with webchat is refused while WEBCHAT_ENABLED is off and accepted while on', () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(parseConditions({ channel: 'webchat' })).toBeNull();
    expect(() => parseRoutingRuleInput(body)).toThrow(RoutingRuleError);
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect(parseRoutingRuleInput(body).conditions).toEqual({ channel: 'webchat' });
  });
  it('a stored webchat rule keeps its channel after the switch is turned off (no catch-all on re-save)', () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(readRule({ conditions: { channel: 'webchat' }, assign_to: body.assign_to })?.conditions).toEqual({ channel: 'webchat' });
    expect(parseConditions({ channel: 'webchat' }, true)).toEqual({ channel: 'webchat' });
    // Still matches nothing but a web chat.
    expect(ruleMatches({ channel: 'webchat' }, { ...base, channel: 'whatsapp' })).toBe(false);
  });
  it('a whatsapp rule never matches a web chat and a webchat rule never matches WhatsApp', () => {
    const web = { ...base, whatsappConfigId: null, channel: 'webchat' as const };
    expect(ruleMatches({ channel: 'whatsapp' }, web)).toBe(false);
    expect(ruleMatches({ channel: 'instagram' }, web)).toBe(false);
    expect(ruleMatches({ channel: 'webchat' }, web)).toBe(true);
    expect(ruleMatches({ channel: 'webchat' }, { ...base, channel: 'whatsapp' })).toBe(false);
    expect(ruleMatches({ whatsapp_config_id: NUMBER }, web)).toBe(false);
  });
});

describe('routing by website widget (v1.2-w7)', () => {
  const WIDGET = 'ABCDEF12-3456-4789-8ABC-DEF123456789';
  const web = { ...base, whatsappConfigId: null, channel: 'webchat' as const };
  it('is accepted only with the website chat channel, while website chat is on', () => {
    expect(parseConditions({ channel: 'webchat', web_widget_id: WIDGET }, true)).toEqual({ channel: 'webchat', web_widget_id: WIDGET.toLowerCase() });
    expect(parseConditions({ channel: 'webchat', web_widget_id: null }, true)).toEqual({ channel: 'webchat' });
    for (const conditions of [{ web_widget_id: WIDGET }, { channel: 'whatsapp', web_widget_id: WIDGET }, { channel: 'webchat', web_widget_id: 'nope' }, { channel: 'webchat', web_widget_id: [WIDGET] }])
      expect(parseConditions(conditions, true), JSON.stringify(conditions)).toBeNull();
    expect(parseConditions({ channel: 'webchat', web_widget_id: WIDGET })).toBeNull();
  });
  it('a stored one is kept after the switch is turned off', () => {
    expect(readRule({ conditions: { channel: 'webchat', web_widget_id: WIDGET }, assign_to: { mode: 'member', user_id: NUMBER } })?.conditions)
      .toEqual({ channel: 'webchat', web_widget_id: WIDGET.toLowerCase() });
  });
  it('matches only that widget, never a conversation without one', () => {
    const conditions = { channel: 'webchat' as const, web_widget_id: WIDGET.toLowerCase() };
    expect(ruleMatches(conditions, { ...web, webWidgetId: WIDGET })).toBe(true);
    expect(ruleMatches(conditions, { ...web, webWidgetId: NUMBER })).toBe(false);
    expect(ruleMatches(conditions, { ...web, webWidgetId: null })).toBe(false);
    expect(ruleMatches(conditions, web)).toBe(false);
    expect(ruleMatches({ channel: 'webchat' }, { ...web, webWidgetId: WIDGET })).toBe(true);
  });
});
