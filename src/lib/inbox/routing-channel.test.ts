import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConditions, ruleMatches } from './routing';

// Phase 11: routing rules can match a conversation's channel.
const NUMBER = '5f0c1a0e-7d1e-4c55-9a43-3b0f2a6c1d11';
const base = { tagIds: new Set<string>(), text: 'hello', whatsappConfigId: NUMBER, withinWorkingHours: true };

describe('routing channel condition', () => {
  it('parses whatsapp and instagram, rejects anything else', () => {
    expect(parseConditions({ channel: 'instagram' })).toEqual({ channel: 'instagram' });
    expect(parseConditions({ channel: 'whatsapp' })).toEqual({ channel: 'whatsapp' });
    expect(parseConditions({ channel: null })).toEqual({});
    expect(parseConditions({ channel: 'sms' })).toBeNull();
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
  it('refuses webchat while WEBCHAT_ENABLED is off and accepts it while on', () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(parseConditions({ channel: 'webchat' })).toBeNull();
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect(parseConditions({ channel: 'webchat' })).toEqual({ channel: 'webchat' });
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
